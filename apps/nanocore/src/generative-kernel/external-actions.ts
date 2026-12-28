import { isDeepStrictEqual } from 'node:util';
import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import {
  type CatalogTargetKind,
  isBoundedMcpJsonSchema,
  isKnownMcpPersonActionEffect,
  isNonPublicWorkerSandboxNetworkHost,
  type McpBindingRecord,
  type McpConfigVersionRecord,
  type McpPersonActionsReader,
  type McpPersonActionTool,
  mcpCatalogContainsRawSecret,
  type ResourceCatalogDocument,
} from '@openkit/config-schema';
import {
  type ConnectorAction,
  type GeneralConnectorAction,
  isGeneralConnectorAction,
  isGeneralConnectorConnection,
  type LegacyConnectorAction,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  ACTION_RECEIPT_RESULT_MAX_BYTES,
  type ActionReceiptExtension,
  findActionReceiptOffMain,
  finishCapabilityCallOffMain,
  mcpToolContactUsage,
  startCapabilityCallOffMain,
} from '../capability/usage-ledger.js';
import {
  type WorkerMcpGateway,
  WorkerMcpGatewayCallError,
  type WorkerMcpGatewayServerInput,
} from '../capability/worker-mcp-gateway.js';
import {
  ConnectorReadError,
  connectorOriginForRegion,
  prepareConnectorRead,
} from '../catalog/action-http.js';
import { actionRegistry } from '../catalog/action-registry.js';
import {
  compileGeneralConnector,
  GeneralConnectorCallError,
  prepareGeneralConnectorCall,
} from '../catalog/connector-compiler.js';
import { connectorGrantCheck } from '../catalog/connector-grant.js';
import {
  readServerCatalogOffMain,
  readWorkspaceCatalogOffMain,
} from '../catalog/connector-review.js';
import { hiddenServerMcpIds, mcpTransportFromDeclaration } from '../catalog/resource-catalog.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { ActionAuthorityTarget } from '../policy/policy-port.js';
import {
  inspectConnectorGrantMetadata,
  inspectGeneralConnectorGrant,
  inspectPersonActionGrants,
  inspectServerConnectorGrants,
  openConnectorActionCredentials,
  openGeneralConnectorCredentials,
  openPersonActionCredentials,
} from '../runtime/team-tool-credentials.js';
import { requireMcpToolArguments } from '../runtime/team-tools.js';
import { toolDefinitionDigest } from '../runtime/tool-definition-review.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { type CredentialPin, decideAction } from './action-decision.js';
import type { ActionDescription } from './action-descriptions.js';

type ActionSearchSummary = OperationOutput<'action.search'>['items'][number];
type McpKey = Extract<OperationInput<'action.describe'>['key'], { readonly origin: 'mcp' }>;
type ConnectorKey = Extract<
  OperationInput<'action.describe'>['key'],
  { readonly origin: 'connector' }
>;
type JsonValue = OperationOutput<'action.read'>['result'];

/** Runtime dependencies owned by Core for external MCP tool and HTTP connector Actions. */
export interface ExternalActionRuntime {
  readonly dataRoot: string;
  readonly vault?: VaultUnlockState | undefined;
  readonly workerMcpGateway?: Pick<WorkerMcpGateway, 'listTools' | 'callTool'> | undefined;
  readonly connectorExchange?: ((request: Request) => Promise<Response>) | undefined;
  /** Test-only opt-in allowing loopback synthetic servers in deterministic tests. */
  readonly allowLoopbackForTest?: boolean | undefined;
}

/** Resolved, currently-eligible pinned external MCP Action ready for describe or execution. */
export interface ResolvedMcpPersonAction {
  readonly credentials: readonly CredentialPin[];
  readonly scope: ResourceCatalogOwner;
  readonly serverId: string;
  readonly endpoint: string;
  readonly catalogDigest: string;
  readonly version: string;
  readonly bindingRevision: number;
  readonly binding: McpBindingRecord;
  readonly versionRecord: McpConfigVersionRecord;
  readonly personActions: McpPersonActionsReader;
  readonly tool: McpPersonActionTool;
  readonly description: Extract<ActionDescription, { readonly key: { readonly origin: 'mcp' } }>;
}

/** Resolved, currently-eligible pinned HTTP connector Action ready for describe or read. */
export interface ResolvedConnectorPersonAction {
  readonly credentials: readonly CredentialPin[];
  readonly pin: ConnectorAction;
  readonly description: OperationOutput<'action.describe'>;
}

/**
 * Positive caller rule for person-scoped external Actions (`origin: 'mcp'` and people-audience connectors).
 * Only a signed-in person or a credential acting for a person may see or invoke them — never a
 * Worker, a Coordinator, an internal Agent query, or any other non-person entry.
 */
export function isPersonActionCaller(context: AdmittedOperationContext): boolean {
  return (
    context.kind === 'public' &&
    context.queryContext === undefined &&
    (context.actor.kind === 'local' ||
      context.actor.kind === 'session' ||
      context.actor.kind === 'token') &&
    (context.actorRef.kind === 'user' ||
      (context.actor.kind === 'token' &&
        (context.actorRef.kind === 'agent' || context.actorRef.kind === 'integration') &&
        context.actorRef.responsibleUserId === context.actor.userId))
  );
}

/**
 * Positive caller rule for Worker-scoped connector Actions (`Design §11`).
 * Workers use connectors only (never remote MCP tools via `action.*`), under the fixed starter of
 * the accepted Task or schedule occurrence with explicit Worker audience and Turn pin.
 */
export function isWorkerConnectorActionCaller(context: AdmittedOperationContext): boolean {
  return context.kind === 'worker' && context.lineage !== undefined;
}

/** Optional pinned connector bindings carried by a Worker's accepted Turn package (`Design §11`). */
export interface WorkerConnectorBindingPin {
  readonly scope: ResourceCatalogOwner;
  readonly entryId: string;
  readonly version: string;
  readonly bindingRevision: number;
}

function workerPinnedConnectors(
  context: AdmittedOperationContext
): readonly WorkerConnectorBindingPin[] | null {
  if (!isWorkerConnectorActionCaller(context)) return null;
  if (context.kind !== 'worker') return null;
  return context.workerConnectorPins ?? [];
}

function workerTurnPinsConnector(
  context: AdmittedOperationContext,
  pin: GeneralConnectorAction
): boolean {
  const pins = workerPinnedConnectors(context);
  if (!pins) return false;
  return pins.some(
    (item) =>
      item.entryId === pin.key.entryId &&
      item.version === pin.version &&
      item.bindingRevision === pin.bindingRevision &&
      item.scope.kind === pin.key.scope.kind &&
      (item.scope.kind === 'server' ||
        (pin.key.scope.kind === 'workspace' &&
          item.scope.workspaceId === pin.key.scope.workspaceId))
  );
}

const externalActionNotFound = (options?: ErrorOptions) =>
  new OperationError(
    'not_found',
    'Action not found. Search again for the Actions that you may call now.',
    404,
    options
  );

const EXTERNAL_CATALOG_UNAVAILABLE_MESSAGE =
  'External Actions are unavailable right now because the catalog could not be read.';

function boundedPurpose(raw: string | undefined, fallback: string): string {
  const text = (raw ?? fallback).trim() || fallback;
  const chars = [...text];
  return chars.length > 512 ? `${chars.slice(0, 511).join('')}…` : text;
}

function inputSummaryFromJsonSchema(schema: Readonly<Record<string, unknown>>): string[] {
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
  return Object.keys(properties)
    .filter((name) => name.length <= 128)
    .slice(0, 128);
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function slotsMatchServerBindings(
  binding: McpBindingRecord,
  personActions: McpPersonActionsReader
): boolean {
  if (binding.credentialBindings.length === 0) return true;
  const workerSlots = binding.credentialBindings.map(({ slot }) => slot).sort();
  const personSlots = personActions.credentialBindings.map(({ slot }) => slot).sort();
  return (
    workerSlots.length === personSlots.length &&
    workerSlots.every((slot, index) => slot === personSlots[index])
  );
}

function mcpPersonActionCatalogDigest(
  scope: ResourceCatalogOwner,
  entryId: string,
  versionRecord: McpConfigVersionRecord,
  binding: McpBindingRecord,
  personActions: McpPersonActionsReader
): string {
  if (versionRecord.declaration.kind !== 'http') {
    throw externalActionNotFound();
  }
  return `sha256:${sha256CanonicalJson({
    scope,
    entryId,
    versionDigest: versionRecord.digest,
    endpoint: versionRecord.declaration.endpoint,
    headers: versionRecord.declaration.headers,
    credentialBindings: personActions.credentialBindings,
    timeoutMs: binding.timeoutMs,
  })}`;
}

function buildResolvedMcpAction(
  scope: ResourceCatalogOwner,
  entryId: string,
  versionRecord: McpConfigVersionRecord,
  binding: McpBindingRecord,
  personActions: McpPersonActionsReader,
  tool: McpPersonActionTool,
  credentials: readonly CredentialPin[]
): ResolvedMcpPersonAction | null {
  if (versionRecord.declaration.kind !== 'http') return null;
  const catalogDigest = mcpPersonActionCatalogDigest(
    scope,
    entryId,
    versionRecord,
    binding,
    personActions
  );
  const version = `sha256:${sha256CanonicalJson({
    catalogDigest,
    toolDigest: toolDefinitionDigest(tool.definition),
    effect: tool.effect,
  })}`;
  const input = toJsonValue(tool.definition.inputSchema);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const baseDescription = {
    key: { origin: 'mcp' as const, scope, serverId: entryId, toolName: tool.name },
    version,
    bindingRevision: binding.revision,
    purpose: boundedPurpose(tool.definition.description, tool.name),
    inputSummary: inputSummaryFromJsonSchema(tool.definition.inputSchema),
    input: input as Record<string, JsonValue>,
    output: { kind: 'mcp-content' as const },
    externallyInfluenced: true as const,
  };
  const description: ResolvedMcpPersonAction['description'] =
    tool.effect === 'write'
      ? { ...baseDescription, effect: 'write', requiresApproval: true }
      : { ...baseDescription, effect: 'read' };
  return {
    scope,
    serverId: entryId,
    credentials,
    endpoint: versionRecord.declaration.endpoint,
    catalogDigest,
    version,
    bindingRevision: binding.revision,
    binding,
    versionRecord,
    personActions,
    tool,
    description,
  };
}

/** Resolve only the captured, confirmed effect. Preview never opens a credential or probes a server. */
export async function previewExternalAction(
  dataRoot: string,
  input: OperationInput<'action.call'>,
  effect: 'read' | 'write',
  worker: boolean
) {
  const { workspaceId, key, version, bindingRevision } = input;
  if (key.origin === 'connector' && key.scope.kind === 'server') {
    const catalog = await readServerCatalogOffMain(dataRoot, CORE_CALLER, undefined, {
      confirmedTargetKinds: ['connector'],
    });
    const pin = actionRegistry.resolveConnectorAction(() => catalog, input);
    if (!pin || pin.action.effect !== effect) return null;
    if (isGeneralConnectorAction(pin)) {
      const audience = worker ? 'workers' : 'people';
      if (
        !pin.connection.audiences[audience] ||
        isNonPublicWorkerSandboxNetworkHost(new URL(pin.connection.endpoint).hostname)
      )
        return null;
      if (pin.authentication.kind === 'header') {
        const check = connectorGrantCheck(pin, audience);
        if (!check || !(await inspectConnectorGrantMetadata(dataRoot, pin.key.scope, check)).usable)
          return null;
      }
      const { url, method, headers, targets, body } = prepareGeneralConnectorCall(
        pin,
        input.arguments
      );
      return {
        endpoint: pin.connection.endpoint,
        accountId: pin.connection.accountId,
        constants: compiledConnectorAction(pin).constants,
        conditionalWrite: pin.action.openapi.conditionalWrite ?? null,
        url,
        method,
        headers,
        targets,
        body,
      };
    }
    if (worker || !pin.connection.shopIds) return null;
    const { url, method, headers, targets, body } = prepareConnectorRead(pin, input.arguments);
    return {
      endpoint: connectorOriginForRegion(pin.connection.region),
      accountId: pin.connection.corporationId,
      url,
      method,
      headers,
      targets,
      body,
    };
  }
  if (key.origin !== 'mcp' || worker) return null;
  const { scope, serverId, toolName } = key;
  if (scope.kind === 'workspace' && scope.workspaceId !== workspaceId) return null;
  const local = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, CORE_CALLER, undefined, {
    confirmedTargetKinds: ['mcp', 'shared-mcp-disable'],
  });
  if (scope.kind === 'server' && hiddenServerMcpIds(local).has(serverId)) return null;
  const catalog =
    scope.kind === 'workspace'
      ? local
      : await readServerCatalogOffMain(dataRoot, CORE_CALLER, undefined, {
          confirmedTargetKinds: ['mcp'],
        });
  const entry = catalog.mcp.entries.find(
    (e) => e.id === serverId && e.availability === 'available'
  );
  const binding = catalog.mcp.bindings.find(
    (b) => b.entryId === serverId && b.enabled && b.revision === bindingRevision
  );
  const record = catalog.mcp.versions.find(
    (v) => v.entryId === serverId && v.digest === entry?.currentVersionDigest
  );
  if (
    !entry ||
    !binding?.personActions ||
    record?.declaration.kind !== 'http' ||
    !binding.allowedTools.includes(toolName) ||
    !slotsMatchServerBindings(binding, binding.personActions)
  )
    return null;
  const matches = binding.personActions.tools.filter((t) => t.name === toolName);
  const tool = matches[0];
  if (
    matches.length !== 1 ||
    !tool ||
    tool.effect !== effect ||
    !isBoundedMcpJsonSchema(tool.definition.inputSchema)
  )
    return null;
  const resolved = buildResolvedMcpAction(
    scope,
    serverId,
    record,
    binding,
    binding.personActions,
    { name: tool.name, effect, definition: tool.definition },
    []
  );
  if (resolved?.version !== version) return null;
  requireMcpToolArguments(tool.definition.inputSchema, input.arguments);
  const { endpoint, headers } = record.declaration;
  const url = new URL(endpoint);
  if (
    isNonPublicWorkerSandboxNetworkHost(url.hostname) ||
    url.search ||
    mcpCatalogContainsRawSecret([endpoint, headers]) ||
    Object.keys(headers).some((name) =>
      /auth|cookie|token|secret|signature|key|password/i.test(name)
    )
  )
    return null;
  return { endpoint, headers, toolName, accountId: null };
}

function compiledConnectorAction(pin: GeneralConnectorAction) {
  return compileGeneralConnector({
    kind: 'http-openapi',
    authentication: pin.authentication,
    ...(pin.connectionFields.length > 0 ? { connectionFields: [...pin.connectionFields] } : {}),
    actions: [pin.action],
  }).actions[0]!;
}

function describeConnectorAction(
  pin: ConnectorAction
): ResolvedConnectorPersonAction['description'] {
  if (isGeneralConnectorAction(pin)) {
    const compiledAction = compiledConnectorAction(pin);
    const input = toJsonValue(compiledAction.callerInputSchema) as Record<string, JsonValue>;
    const output = compiledAction.emptyBody
      ? ({ kind: 'empty' as const } as const)
      : (toJsonValue(compiledAction.outputSchema ?? {}) as Record<string, JsonValue>);
    return {
      key: pin.key,
      version: pin.version,
      bindingRevision: pin.bindingRevision,
      purpose: pin.action.purpose,
      effect: pin.action.effect,
      inputSummary: inputSummaryFromJsonSchema(compiledAction.callerInputSchema),
      input,
      output,
      externallyInfluenced: true,
      ...(pin.action.effect === 'write' ? { requiresApproval: true } : {}),
    };
  }
  return {
    key: pin.key,
    version: pin.version,
    bindingRevision: pin.bindingRevision,
    purpose: pin.action.purpose,
    effect: pin.action.effect,
    inputSummary: Object.keys(pin.action.input.properties).slice(0, 128),
    input: pin.action.input,
    output: pin.action.output,
  };
}

/**
 * Reads both Workspace and Server confirmed catalogs off-Main.
 * Fails closed with 503 if either catalog cannot be read or is unconfirmed so Server tools
 * switched off or shadowed in the Workspace are never silently exposed or callable.
 */
async function readWorkspaceAndServerCatalogs(
  dataRoot: string,
  workspaceId: string,
  context: AdmittedOperationContext,
  serverConfirmedTargetKinds: readonly CatalogTargetKind[] = ['mcp', 'connector']
): Promise<{
  readonly workspaceCatalog: ResourceCatalogDocument;
  readonly serverCatalog: ResourceCatalogDocument;
}> {
  try {
    const [workspaceCatalog, serverCatalog] = await Promise.all([
      readWorkspaceCatalogOffMain(dataRoot, workspaceId, context.caller, context.signal, {
        confirmedTargetKinds: ['mcp', 'shared-mcp-disable'],
      }),
      readServerCatalogOffMain(dataRoot, context.caller, context.signal, {
        confirmedTargetKinds: serverConfirmedTargetKinds,
      }),
    ]);
    return { workspaceCatalog, serverCatalog };
  } catch (error) {
    logRedactedErrorCause('action.external.catalog-unavailable', error, {});
    throw new OperationError('action_unavailable', EXTERNAL_CATALOG_UNAVAILABLE_MESSAGE, 503, {
      cause: error,
    });
  }
}

async function collectMcpActionsFromCatalog(
  runtime: ExternalActionRuntime,
  catalog: ResourceCatalogDocument,
  scope: ResourceCatalogOwner,
  skipServerIds: ReadonlySet<string>
): Promise<ResolvedMcpPersonAction[]> {
  const results: ResolvedMcpPersonAction[] = [];
  for (const entry of catalog.mcp.entries) {
    if (entry.availability !== 'available' || skipServerIds.has(entry.id)) continue;
    const binding = catalog.mcp.bindings.find((candidate) => candidate.entryId === entry.id);
    if (!binding?.enabled || !binding.personActions) continue;
    const versionRecord = catalog.mcp.versions.find(
      (candidate) =>
        candidate.entryId === entry.id && candidate.digest === entry.currentVersionDigest
    );
    if (!versionRecord || versionRecord.declaration.kind !== 'http') continue;
    const personActions = binding.personActions;
    if (!slotsMatchServerBindings(binding, personActions)) continue;
    let credentials: readonly CredentialPin[] = [];
    if (personActions.credentialBindings.length > 0) {
      if (!runtime.vault) continue;
      const current = await inspectPersonActionGrants(runtime.dataRoot, runtime.vault, {
        scope,
        serverId: entry.id,
        endpoint: versionRecord.declaration.endpoint,
        credentialBindings: personActions.credentialBindings,
      });
      if (!current) continue;
      credentials = current;
    }
    const allowedSet = new Set(binding.allowedTools);
    const nameCounts = new Map<string, number>();
    for (const tool of personActions.tools) {
      nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
    }
    for (const tool of personActions.tools) {
      // Runtime checks fail closed on removed tools, duplicates, unknown effects, or unbounded schemas.
      if (!allowedSet.has(tool.name)) continue;
      if ((nameCounts.get(tool.name) ?? 0) > 1) continue;
      if (!isKnownMcpPersonActionEffect(tool.effect)) continue;
      if (!isBoundedMcpJsonSchema(tool.definition.inputSchema)) continue;
      const narrowedTool: McpPersonActionTool = {
        name: tool.name,
        effect: tool.effect,
        definition: {
          name: tool.definition.name,
          ...(tool.definition.description === undefined
            ? {}
            : { description: tool.definition.description }),
          inputSchema: tool.definition.inputSchema,
        },
      };
      const resolved = buildResolvedMcpAction(
        scope,
        entry.id,
        versionRecord,
        binding,
        personActions,
        narrowedTool,
        credentials
      );
      if (resolved) results.push(resolved);
    }
  }
  return results;
}

/** Lists all currently visible external MCP and Server Connector Action summaries for one Workspace. */
export type ResolvedExternalAction = ResolvedMcpPersonAction | ResolvedConnectorPersonAction;

export function externalTarget(
  workspaceId: string,
  resolved: ResolvedExternalAction,
  context: AdmittedOperationContext
): ActionAuthorityTarget {
  const {
    credentials,
    description: { version, bindingRevision, effect },
  } = resolved;
  const identity =
    'pin' in resolved
      ? {
          origin: 'connector' as const,
          scope: resolved.pin.key.scope,
          sourceId: resolved.pin.key.entryId,
          connection: resolved.pin.connection,
          authentication: isGeneralConnectorAction(resolved.pin)
            ? resolved.pin.authentication
            : { kind: 'signature' },
          endpoint: isGeneralConnectorAction(resolved.pin)
            ? resolved.pin.connection.endpoint
            : connectorOriginForRegion(resolved.pin.connection.region),
          accountId: isGeneralConnectorAction(resolved.pin)
            ? resolved.pin.connection.accountId
            : null,
        }
      : {
          origin: 'mcp' as const,
          scope: resolved.scope,
          sourceId: resolved.serverId,
          catalogDigest: resolved.catalogDigest,
          endpoint: resolved.endpoint,
          accountId: null,
        };
  if (identity.scope.kind === 'workspace' && identity.scope.workspaceId !== workspaceId)
    throw externalActionNotFound();
  // These are the validated catalog settings and Vault identities, never opened values.
  const source = { sourceId: identity.sourceId, sourceScope: identity.scope.kind };
  return {
    workspaceId,
    origin: identity.origin,
    ...source,
    connectionId: `sha256:${sha256CanonicalJson({
      ...identity,
      revision: bindingRevision,
      audience: context.kind === 'worker' ? 'workers' : 'people',
      credentials,
    })}`,
    connectionRevision: bindingRevision,
    actionId: 'tool' in resolved ? resolved.tool.name : resolved.pin.key.actionId,
    actionVersion: version,
    effect,
    accountId: identity.accountId,
    credentialVersion: credentials.length === 1 ? credentials[0]!.secretVersion : null,
  };
}

async function resolveConnector(
  runtime: ExternalActionRuntime,
  pin: ConnectorAction,
  context: AdmittedOperationContext
): Promise<ResolvedConnectorPersonAction | null> {
  const worker = isWorkerConnectorActionCaller(context);
  if (isGeneralConnectorAction(pin)) {
    if (worker && !workerTurnPinsConnector(context, pin)) return null;
    const grant = await inspectGeneralConnectorGrant(
      runtime.dataRoot,
      runtime.vault,
      pin,
      worker ? 'workers' : 'people'
    );
    if (!grant.usable) return null;
    const credentials: CredentialPin[] = [];
    if (pin.authentication.kind === 'header') {
      if (!grant.grantId || !grant.referenceId || !grant.field || grant.secretVersion === null)
        return null;
      credentials.push({
        grantId: grant.grantId,
        referenceId: grant.referenceId,
        field: grant.field,
        secretVersion: grant.secretVersion,
      });
    }
    return { pin, credentials, description: describeConnectorAction(pin) };
  }
  if (worker || !runtime.vault || pin.connection.shopIds === undefined) return null;
  const credentials = await inspectServerConnectorGrants(runtime.dataRoot, runtime.vault, pin);
  return credentials && { pin, credentials, description: describeConnectorAction(pin) };
}

async function visible(
  runtimeTarget: ResolvedExternalAction,
  workspaceId: string,
  context: AdmittedOperationContext
) {
  const target = externalTarget(workspaceId, runtimeTarget, context);
  try {
    await decideAction(context, target, 'action.discover');
    await decideAction(
      context,
      target,
      target.effect === 'write' ? 'action.execute' : 'action.read'
    );
    return true;
  } catch (error) {
    if (error instanceof OperationError && error.code === 'not_found') return false;
    throw error;
  }
}

export async function listExternalActionSummaries(
  runtime: ExternalActionRuntime,
  workspaceId: string,
  context: AdmittedOperationContext
): Promise<ActionSearchSummary[]> {
  const isPerson = isPersonActionCaller(context);
  const isWorker = isWorkerConnectorActionCaller(context);
  if (!isPerson && !isWorker) return [];
  const canRead = context.mayReadActions === true;
  const canCall = context.mayCallActions === true;
  if (!canRead && !canCall) return [];

  const { workspaceCatalog, serverCatalog } = await readWorkspaceAndServerCatalogs(
    runtime.dataRoot,
    workspaceId,
    context
  );
  const items: ActionSearchSummary[] = [];

  const workspaceScope: ResourceCatalogOwner = { kind: 'workspace', workspaceId };
  const serverScope: ResourceCatalogOwner = { kind: 'server' };

  // Remote MCP tools via `action.*` remain strictly person-only (Workers use their own MCP binding).
  if (isPerson) {
    const shadowedOrDisabledServerIds = hiddenServerMcpIds(workspaceCatalog);

    const mcpActions: ResolvedMcpPersonAction[] = [
      ...(await collectMcpActionsFromCatalog(runtime, workspaceCatalog, workspaceScope, new Set())),
      ...(await collectMcpActionsFromCatalog(
        runtime,
        serverCatalog,
        serverScope,
        shadowedOrDisabledServerIds
      )),
    ];
    for (const resolved of mcpActions) {
      if (resolved.tool.effect === 'read' && !canRead) continue;
      if (resolved.tool.effect === 'write' && !canCall) continue;
      if (!(await visible(resolved, workspaceId, context))) continue;
      const { key, version, bindingRevision, purpose, effect, inputSummary, externallyInfluenced } =
        resolved.description;
      items.push({
        key,
        version,
        bindingRevision,
        purpose,
        effect,
        inputSummary,
        externallyInfluenced,
      });
    }
  }

  for (const pin of actionRegistry.connectorActions(serverCatalog, serverScope, workspaceId)) {
    if (pin.action.effect === 'read' ? !canRead : !canCall) continue;
    const resolved = await resolveConnector(runtime, pin, context);
    if (!resolved || !(await visible(resolved, workspaceId, context))) continue;
    const desc = resolved.description;
    items.push({
      key: desc.key,
      version: desc.version,
      bindingRevision: desc.bindingRevision,
      purpose: desc.purpose,
      effect: desc.effect,
      inputSummary: desc.inputSummary,
      ...(desc.externallyInfluenced ? { externallyInfluenced: true } : {}),
    });
  }

  return items;
}

/** Resolves one exact pinned MCP Action if currently eligible for this person caller. */
export async function findPinnedMcpAction(
  runtime: ExternalActionRuntime,
  input: {
    readonly workspaceId: string;
    readonly key: McpKey;
    readonly version: string;
    readonly bindingRevision: number;
  },
  context: AdmittedOperationContext
): Promise<ResolvedMcpPersonAction | null> {
  if (!isPersonActionCaller(context)) return null;
  const { workspaceId, key, version, bindingRevision } = input;
  if (key.scope.kind === 'workspace' && key.scope.workspaceId !== workspaceId) return null;

  const { workspaceCatalog, serverCatalog } = await readWorkspaceAndServerCatalogs(
    runtime.dataRoot,
    workspaceId,
    context,
    ['mcp']
  );
  if (key.scope.kind === 'server' && hiddenServerMcpIds(workspaceCatalog).has(key.serverId))
    return null;
  const catalog = key.scope.kind === 'workspace' ? workspaceCatalog : serverCatalog;
  const candidates = await collectMcpActionsFromCatalog(runtime, catalog, key.scope, new Set());
  const matched = candidates.find(
    (candidate) =>
      candidate.serverId === key.serverId &&
      candidate.tool.name === key.toolName &&
      candidate.version === version &&
      candidate.bindingRevision === bindingRevision
  );
  return matched ?? null;
}

/** Resolves one exact pinned Server HTTP Connector Action if currently eligible for this caller. */
export async function findPinnedConnectorAction(
  runtime: ExternalActionRuntime,
  input: {
    readonly workspaceId: string;
    readonly key: ConnectorKey;
    readonly version: string;
    readonly bindingRevision: number;
  },
  context: AdmittedOperationContext
): Promise<ResolvedConnectorPersonAction | null> {
  const isPerson = isPersonActionCaller(context);
  const isWorker = isWorkerConnectorActionCaller(context);
  if (!isPerson && !isWorker) return null;
  if (input.key.scope.kind !== 'server') return null;
  let catalog: ResourceCatalogDocument;
  try {
    catalog = await readServerCatalogOffMain(runtime.dataRoot, context.caller, context.signal, {
      confirmedTargetKinds: ['connector'],
    });
  } catch (error) {
    logRedactedErrorCause('action.connector.catalog-unavailable', error, {});
    throw new OperationError('action_unavailable', EXTERNAL_CATALOG_UNAVAILABLE_MESSAGE, 503, {
      cause: error,
    });
  }
  const pin = actionRegistry.resolveConnectorAction(() => catalog, input);
  return pin ? resolveConnector(runtime, pin, context) : null;
}

/** Builds the gateway server input for a person-Action MCP call without fabricating a Worker. */
function buildPersonMcpGatewayServer(
  resolved: ResolvedMcpPersonAction
): WorkerMcpGatewayServerInput['server'] {
  if (resolved.versionRecord.declaration.kind !== 'http') {
    throw externalActionNotFound();
  }
  return {
    id: resolved.serverId,
    ...(resolved.scope.kind === 'server' ? { scope: 'server' as const } : {}),
    transport: mcpTransportFromDeclaration(resolved.versionRecord.declaration),
    timeoutMs: resolved.binding.timeoutMs,
    packageRootDigest: resolved.versionRecord.packageRootDigest,
    catalogDigest: resolved.catalogDigest,
  };
}

/** Verifies the live server still advertises the exact accepted tool definition (10s cache bound). */
async function verifyLiveToolDefinition(
  gateway: Pick<WorkerMcpGateway, 'listTools'>,
  connection: WorkerMcpGatewayServerInput,
  tool: McpPersonActionTool,
  recordDelivery: () => Promise<void>
): Promise<void> {
  let live: Awaited<ReturnType<WorkerMcpGateway['listTools']>>;
  try {
    live = await gateway.listTools(connection);
  } catch (error) {
    if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized) {
      await recordDelivery();
    }
    throw error;
  }
  if (live.credentialsMaterialized !== false && connection.credentials) {
    await recordDelivery();
  }
  const matched = live.tools.find((candidate) => candidate.name === tool.name);
  if (
    !matched ||
    toolDefinitionDigest({
      name: matched.name,
      ...(matched.description === undefined ? {} : { description: matched.description }),
      inputSchema: matched.inputSchema as Record<string, unknown>,
    }) !== toolDefinitionDigest(tool.definition)
  ) {
    throw externalActionNotFound();
  }
}

interface PreparedMcpCall {
  readonly resolved: ResolvedMcpPersonAction;
  readonly validatedArgs: Record<string, unknown>;
  readonly owner: {
    readonly scope: 'workspace';
    readonly dataRoot: string;
    readonly workspaceId: string;
  };
  readonly callContext: {
    readonly workspaceId: string;
    readonly authorityActor: AdmittedOperationContext['actorRef'];
    readonly delegatedBy?: AdmittedOperationContext['delegatedBy'];
    readonly authentication?: AdmittedOperationContext['authentication'];
    readonly threadId: string | null;
    readonly turnId: string | null;
    readonly agentId: null;
    readonly launchId: null;
    readonly packageSnapshotId: null;
    readonly family: 'mcp';
    readonly operation: 'action.read' | 'action.call';
    readonly capabilityId: string;
    readonly serviceRef: string;
    readonly redactionClass: 'metadata-only';
  };
  readonly openAndVerify: (callId: string) => Promise<{
    readonly connection: WorkerMcpGatewayServerInput;
    readonly recheckAdmission: () => Promise<void>;
    readonly recordDelivery: () => Promise<void>;
    readonly invoke: () => Promise<JsonValue>;
  }>;
}

/**
 * Shared preparation and invocation owner for both read-only and mutating external MCP Actions.
 * Validates caller, pin, arguments, credentials, rechecks, live tool definition, and delivery receipts.
 */
async function prepareMcpActionCall(
  runtime: ExternalActionRuntime,
  input: {
    readonly workspaceId: string;
    readonly key: McpKey;
    readonly version: string;
    readonly bindingRevision: number;
    readonly arguments: Record<string, unknown>;
  },
  effect: 'read' | 'write',
  context: AdmittedOperationContext
): Promise<PreparedMcpCall> {
  if (!isPersonActionCaller(context)) throw externalActionNotFound();
  const gateway = runtime.workerMcpGateway;
  const vault = runtime.vault;
  if (!gateway || !vault) {
    throw new OperationError('action_unavailable', 'External Action gateway is unavailable.', 503);
  }
  const resolved = await findPinnedMcpAction(runtime, input, context);
  if (!resolved || resolved.tool.effect !== effect) throw externalActionNotFound();
  await context.recheckAdmission?.();

  let validatedArgs: Record<string, unknown>;
  try {
    validatedArgs = requireMcpToolArguments(resolved.tool.definition.inputSchema, input.arguments);
  } catch (error) {
    if (error instanceof OperationError && error.code === 'mcp-invalid-arguments') {
      throw new OperationError('validation_failed', error.message, 400, { cause: error });
    }
    throw error;
  }

  const operation = effect === 'read' ? ('action.read' as const) : ('action.call' as const);
  const server = buildPersonMcpGatewayServer(resolved);
  return {
    resolved,
    validatedArgs,
    owner: {
      scope: 'workspace',
      dataRoot: runtime.dataRoot,
      workspaceId: input.workspaceId,
    },
    callContext: {
      workspaceId: input.workspaceId,
      authorityActor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(context.authentication === undefined ? {} : { authentication: context.authentication }),
      threadId: context.actionAudit?.threadId ?? null,
      turnId: context.actionAudit?.turnId ?? null,
      agentId: null,
      launchId: null,
      packageSnapshotId: null,
      family: 'mcp',
      operation,
      capabilityId: `mcp.${resolved.serverId}`,
      serviceRef: resolved.serverId,
      redactionClass: 'metadata-only',
    },
    openAndVerify: async (callId) => {
      const credentials = await openPersonActionCredentials(runtime.dataRoot, vault, {
        scope: resolved.scope,
        workspaceId: input.workspaceId,
        serverId: resolved.serverId,
        endpoint: resolved.endpoint,
        credentialBindings: resolved.personActions.credentialBindings,
        operation,
        callId,
        actor: context.actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      });
      const recheckAdmission = async () => {
        await context.recheckAdmission?.();
        const fresh = await findPinnedMcpAction(runtime, input, context);
        if (!fresh || fresh.tool.effect !== effect) throw externalActionNotFound();
        await credentials.check();
      };
      await recheckAdmission();

      let deliveryRecorded = false;
      const recordDelivery = async () => {
        if (deliveryRecorded) return;
        await credentials.delivered().catch((cause: unknown) => {
          throw new WorkerMcpGatewayCallError(
            'outcome_unknown',
            'The use of a credential could not be recorded.',
            503,
            'unknown',
            false,
            true,
            {},
            { cause }
          );
        });
        deliveryRecorded = true;
      };

      const connection: WorkerMcpGatewayServerInput = {
        server,
        workspaceId: input.workspaceId,
        ...(context.signal ? { signal: context.signal } : {}),
        sessionPartition: 'person-action',
        ...(context.actorRef.kind === 'user' ? { accountPartition: context.actorRef.id } : {}),
        credentialGrantIds: credentials.grantIds,
        credentialVersions: credentials.credentialVersions,
        recheckAdmission,
        ...(credentials.material ? { credentials: credentials.material } : {}),
      };

      await verifyLiveToolDefinition(gateway, connection, resolved.tool, recordDelivery);

      return {
        connection,
        recheckAdmission,
        recordDelivery,
        invoke: async () => {
          let rawResult: Awaited<ReturnType<WorkerMcpGateway['callTool']>>;
          try {
            rawResult = await gateway.callTool({
              ...connection,
              toolName: resolved.tool.name,
              arguments: validatedArgs,
            });
          } catch (error) {
            if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized) {
              await recordDelivery();
            }
            throw error;
          }
          if (connection.credentials) await recordDelivery();
          return toJsonValue(rawResult);
        },
      };
    },
  };
}

function gatewayFailureDetails(error: unknown): {
  readonly upstreamHttpStatus?: number;
  readonly refusedResultBytes?: number;
} {
  if (!(error instanceof WorkerMcpGatewayCallError)) return {};
  return {
    ...(error.upstreamHttpStatus === undefined
      ? {}
      : { upstreamHttpStatus: error.upstreamHttpStatus }),
    ...(error.refusedResultBytes === undefined
      ? {}
      : { refusedResultBytes: error.refusedResultBytes }),
  };
}

function actionHistory({ actionAudit }: AdmittedOperationContext) {
  return {
    actionSummary: actionAudit?.summary,
    ...(actionAudit?.commandRequestId
      ? { auditLineage: { commandRequestId: actionAudit.commandRequestId } }
      : {}),
  };
}

/** Executes one pinned read-only external MCP tool through the shared Gateway without a Worker. */
export async function executeMcpActionRead(
  runtime: ExternalActionRuntime,
  input: OperationInput<'action.read'> & { readonly key: McpKey },
  context: AdmittedOperationContext
): Promise<OperationOutput<'action.read'>> {
  const prepared = await prepareMcpActionCall(runtime, input, 'read', context);
  const started = await startCapabilityCallOffMain(prepared.owner, {
    callId: allocateEntityId('cap'),
    ...actionHistory(context),
    context: prepared.callContext,
  });

  let recorded = false;
  try {
    const ready = await prepared.openAndVerify(started.id);
    const jsonResult = await ready.invoke();
    const now = new Date().toISOString();
    await finishCapabilityCallOffMain(prepared.owner, {
      callId: started.id,
      status: 'succeeded',
      errorCode: null,
      usage: { call: started, ...mcpToolContactUsage(now) },
      now,
    });
    recorded = true;
    // Independent disclosure recheck after recording the completed in-flight call (Withdrawal rule).
    await context.recheckAdmission?.();
    return { result: jsonResult, externallyInfluenced: true };
  } catch (error) {
    if (recorded) throw error;
    const isUnknown =
      error instanceof WorkerMcpGatewayCallError && error.upstreamEffect === 'unknown';
    const isDenied =
      error instanceof OperationError && (error.status === 403 || error.status === 404);
    const status = isUnknown ? 'unknown' : isDenied ? 'denied' : 'failed';
    const errorCode =
      error instanceof OperationError
        ? error.code
        : error instanceof WorkerMcpGatewayCallError
          ? error.code
          : 'mcp_action_read_failed';
    await finishCapabilityCallOffMain(prepared.owner, {
      callId: started.id,
      status,
      errorCode,
      ...gatewayFailureDetails(error),
    }).catch(() => undefined);
    if (isUnknown) {
      throw new OperationError(
        'outcome_unknown',
        'It is not known whether the external Action read completed.',
        503,
        { details: { capabilityCallId: started.id }, cause: error }
      );
    }
    if (error instanceof OperationError) throw error;
    if (error instanceof WorkerMcpGatewayCallError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    throw new OperationError('mcp_action_read_failed', 'External Action read failed.', 502, {
      cause: error,
    });
  }
}

/**
 * Executes one pinned mutating external MCP tool with an atomic `capability_calls` receipt.
 * Pre-contact checks run before inserting the receipt so drift or revoked grants leave zero receipt.
 */
export async function executeMcpActionWrite(
  runtime: ExternalActionRuntime,
  input: OperationInput<'action.call'> & { readonly key: McpKey },
  context: AdmittedOperationContext,
  activeMcpWriteKeys: Set<string>,
  actionApprovalId?: string
): Promise<OperationOutput<'action.call'>> {
  const prepared = await prepareMcpActionCall(runtime, input, 'write', context);
  const callId = allocateEntityId('cap');
  const ready = await prepared.openAndVerify(callId);
  await ready.recheckAdmission();

  const baseReceipt: ActionReceiptExtension = {
    actorRef: context.actorRef,
    argumentsDigest: `sha256:${sha256CanonicalJson(input.arguments)}`,
    targetKey: { ...input.key, version: input.version, bindingRevision: input.bindingRevision },
  };
  const started = await startCapabilityCallOffMain(prepared.owner, {
    ...actionHistory(context),
    callId,
    actionReceipt: baseReceipt,
    actionApprovalId,
    context: {
      ...prepared.callContext,
      requestId: input.requestId,
    },
  });
  if (!started.inserted) {
    throw new OperationError(
      'outcome_unknown',
      'A prior attempt already owns this requestId. Inspect current state before sending a new call.',
      409,
      { details: { capabilityCallId: started.id } }
    );
  }

  const inFlightKey = JSON.stringify([input.workspaceId, input.requestId]);
  activeMcpWriteKeys.add(inFlightKey);
  let finishing = false;
  try {
    const jsonResult = await ready.invoke();
    const resultBytes = Buffer.byteLength(JSON.stringify(jsonResult), 'utf8');
    const finalReceipt: ActionReceiptExtension =
      resultBytes <= ACTION_RECEIPT_RESULT_MAX_BYTES
        ? { ...baseReceipt, result: jsonResult }
        : {
            ...baseReceipt,
            resultOmitted: true,
            resultOmittedReason: 'result_too_large',
          };
    const now = new Date().toISOString();
    // A refused or unacknowledged finish cannot publish the reply or start another finish.
    finishing = true;
    await finishCapabilityCallOffMain(prepared.owner, {
      callId: started.id,
      status: 'succeeded',
      errorCode: null,
      actionReceipt: finalReceipt,
      usage: { call: started, ...mcpToolContactUsage(now) },
      now,
    }).catch((cause: unknown) => {
      throw new OperationError(
        'recovery_required',
        'The MCP write outcome could not be confirmed. Inspect the external system before making a new request.',
        409,
        { details: { capabilityCallId: started.id }, cause }
      );
    });
    context.actionAudit?.onWriteRecorded?.();
    // Independent disclosure recheck after recording the completed write receipt (Withdrawal rule).
    await context.recheckAdmission?.();
    return { result: jsonResult, externallyInfluenced: true };
  } catch (error) {
    if (finishing) throw error;
    const definitelyNotContacted =
      error instanceof WorkerMcpGatewayCallError && error.upstreamEffect === 'not-contacted';
    const terminalStatus = definitelyNotContacted ? 'failed' : 'unknown';
    const errorCode =
      error instanceof OperationError
        ? error.code
        : error instanceof WorkerMcpGatewayCallError
          ? error.code
          : 'outcome_unknown';
    await finishCapabilityCallOffMain(prepared.owner, {
      callId: started.id,
      status: terminalStatus,
      errorCode,
      ...gatewayFailureDetails(error),
    }).catch(() => undefined);
    if (definitelyNotContacted) {
      throw new OperationError(
        'action_not_run',
        'The call did not run before contact failed. A new call needs a new requestId.',
        409,
        { cause: error }
      );
    }
    throw new OperationError(
      'outcome_unknown',
      'It is not known whether the external Action ran. Do not send it again under a new requestId.',
      409,
      { details: { capabilityCallId: started.id }, cause: error }
    );
  } finally {
    activeMcpWriteKeys.delete(inFlightKey);
  }
}

/** Executes one pinned Server HTTP Connector read (legacy signature or general OpenAPI subset). */
export async function executeConnectorActionRead(
  runtime: ExternalActionRuntime,
  input: OperationInput<'action.read'> & { readonly key: ConnectorKey },
  context: AdmittedOperationContext
): Promise<OperationOutput<'action.read'>> {
  const isPerson = isPersonActionCaller(context);
  const isWorker = isWorkerConnectorActionCaller(context);
  if (!isPerson && !isWorker) throw externalActionNotFound();
  if (input.key.scope.kind !== 'server') throw externalActionNotFound();
  const resolved = await findPinnedConnectorAction(runtime, input, context);
  if (!resolved) throw externalActionNotFound();
  const { pin } = resolved;

  if (isGeneralConnectorAction(pin)) {
    if (pin.action.effect !== 'read') throw externalActionNotFound();
    return await executeGeneralConnectorRead(
      runtime,
      pin,
      input,
      context,
      isWorker ? 'workers' : 'people',
      resolved.credentials[0]?.secretVersion
    );
  }
  if (!isPerson) throw externalActionNotFound();
  if (!runtime.vault) {
    throw new OperationError('action_unavailable', 'Vault backend is unavailable.', 503);
  }
  return await executeLegacyConnectorRead(runtime, pin, input, context);
}

async function executeGeneralConnectorRead(
  runtime: ExternalActionRuntime,
  pin: GeneralConnectorAction,
  input: OperationInput<'action.read'> & { readonly key: ConnectorKey },
  context: AdmittedOperationContext,
  audience: 'people' | 'workers',
  expectedVersion: number | undefined
): Promise<OperationOutput<'action.read'>> {
  let prepared: ReturnType<typeof prepareGeneralConnectorCall>;
  try {
    prepared = prepareGeneralConnectorCall(pin, input.arguments);
  } catch (error) {
    throw new OperationError('validation_failed', 'Invalid connector Action arguments.', 400, {
      cause: error,
    });
  }

  const owner = {
    scope: 'workspace' as const,
    dataRoot: runtime.dataRoot,
    workspaceId: input.workspaceId,
  };
  const lineage = context.kind === 'worker' ? context.lineage : undefined;
  const started = await startCapabilityCallOffMain(owner, {
    ...actionHistory(context),
    callId: allocateEntityId('cap'),
    context: {
      workspaceId: input.workspaceId,
      authorityActor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(context.authentication === undefined ? {} : { authentication: context.authentication }),
      threadId: lineage?.threadId ?? context.actionAudit?.threadId ?? null,
      turnId: lineage?.turnId ?? context.actionAudit?.turnId ?? null,
      agentId: lineage && context.actorRef.kind === 'agent' ? context.actorRef.id : null,
      launchId: lineage?.launchId ?? null,
      packageSnapshotId: lineage?.packageSnapshotId ?? null,
      family: 'mcp',
      operation: 'action.read',
      capabilityId: `connector.${pin.key.entryId}.${pin.key.actionId}`,
      serviceRef: pin.key.entryId,
      redactionClass: 'metadata-only',
    },
  });

  let recorded = false;
  try {
    const credentials = await openGeneralConnectorCredentials(runtime.dataRoot, runtime.vault, {
      workspaceId: input.workspaceId,
      pin,
      expectedVersion,
      audience,
      callId: started.id,
      actor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      launchId: lineage?.launchId ?? null,
    });
    const recheckAdmission = async () => {
      await context.recheckAdmission?.();
      const catalog = await readServerCatalogOffMain(
        runtime.dataRoot,
        context.caller,
        context.signal,
        { confirmedTargetKinds: ['connector'] }
      );
      if (!actionRegistry.connectorStillBound(() => catalog, pin)) {
        throw externalActionNotFound();
      }
      await credentials.check();
    };
    const exchangeFn = runtime.connectorExchange ?? globalThis.fetch;
    let exchangeEntered = false;
    const dispatched = await prepared.dispatch({
      secret: credentials.secret,
      signal: context.signal ?? new AbortController().signal,
      allowLoopbackForTest: runtime.allowLoopbackForTest,
      deferReleaseCheck: true,
      recheckAdmission,
      exchange: async (request) => {
        exchangeEntered = true;
        return await exchangeFn(request);
      },
    });
    if (exchangeEntered) await credentials.delivered();
    const now = new Date().toISOString();
    await finishCapabilityCallOffMain(owner, {
      callId: started.id,
      status: 'succeeded',
      errorCode: null,
      usage: { call: started, ...mcpToolContactUsage(now) },
      now,
    });
    recorded = true;
    // Independent disclosure recheck after recording completion (Withdrawal rule).
    await context.recheckAdmission?.();
    return {
      result: toJsonValue(dispatched.result),
      externallyInfluenced: true,
      ...(dispatched.incomplete ? { incomplete: true as const } : {}),
    };
  } catch (error) {
    if (recorded) throw error;
    if (error instanceof GeneralConnectorCallError) {
      const status = error.outcome === 'precondition_failed' ? 'failed' : error.outcome;
      await finishCapabilityCallOffMain(owner, {
        callId: started.id,
        status,
        errorCode: `connector_read_${error.outcome}`,
      }).catch(() => undefined);
      if (error.outcome === 'unknown') {
        throw new OperationError('outcome_unknown', error.message, 503, {
          details: { capabilityCallId: started.id, traceId: error.traceId },
          cause: error,
        });
      }
      if (error.outcome === 'denied') {
        throw new OperationError(
          'not_found',
          'Action not found. Search again for the Actions that you may call now.',
          404,
          { cause: error }
        );
      }
      throw new OperationError('connector_read_failed', error.message, 502, {
        details: { capabilityCallId: started.id, traceId: error.traceId },
        cause: error,
      });
    }
    logRedactedErrorCause('action.connector.read-failed', error, {});
    await finishCapabilityCallOffMain(owner, {
      callId: started.id,
      status: error instanceof OperationError && error.status === 404 ? 'denied' : 'failed',
      errorCode: error instanceof OperationError ? error.code : 'connector_read_failed',
    }).catch(() => undefined);
    if (error instanceof OperationError) throw error;
    throw new OperationError('connector_read_failed', 'Connector read failed.', 502, {
      cause: error,
    });
  }
}

/**
 * Executes one pinned mutating general HTTP-OpenAPI connector Action with an atomic
 * `capability_calls` receipt (`openkit.action/receipt`) so lost or partial writes stay unknown
 * across restart and never resend.
 */
export async function executeConnectorActionWrite(
  runtime: ExternalActionRuntime,
  input: OperationInput<'action.call'> & { readonly key: ConnectorKey },
  context: AdmittedOperationContext,
  activeWriteKeys: Set<string>,
  actionApprovalId?: string
): Promise<OperationOutput<'action.call'>> {
  const isPerson = isPersonActionCaller(context);
  const isWorker = isWorkerConnectorActionCaller(context);
  if (!isPerson && !isWorker) throw externalActionNotFound();
  if (input.key.scope.kind !== 'server') throw externalActionNotFound();
  const resolved = await findPinnedConnectorAction(runtime, input, context);
  if (
    !resolved ||
    !isGeneralConnectorAction(resolved.pin) ||
    resolved.pin.action.effect !== 'write'
  ) {
    throw externalActionNotFound();
  }
  const pin = resolved.pin;
  const audience = isWorker ? 'workers' : 'people';

  let prepared: ReturnType<typeof prepareGeneralConnectorCall>;
  try {
    prepared = prepareGeneralConnectorCall(pin, input.arguments);
  } catch (error) {
    throw new OperationError('validation_failed', 'Invalid connector Action arguments.', 400, {
      cause: error,
    });
  }

  const owner = {
    scope: 'workspace' as const,
    dataRoot: runtime.dataRoot,
    workspaceId: input.workspaceId,
  };
  const lineage = context.kind === 'worker' ? context.lineage : undefined;
  const callId = allocateEntityId('cap');
  const credentials = await openGeneralConnectorCredentials(runtime.dataRoot, runtime.vault, {
    workspaceId: input.workspaceId,
    pin,
    expectedVersion: resolved.credentials[0]?.secretVersion,
    audience,
    callId,
    actor: context.actorRef,
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    launchId: lineage?.launchId ?? null,
  });
  const recheckAdmission = async () => {
    await context.recheckAdmission?.();
    const catalog = await readServerCatalogOffMain(
      runtime.dataRoot,
      context.caller,
      context.signal,
      { confirmedTargetKinds: ['connector'] }
    );
    if (!actionRegistry.connectorStillBound(() => catalog, pin)) {
      throw externalActionNotFound();
    }
    await credentials.check();
  };
  await recheckAdmission();

  const baseReceipt: ActionReceiptExtension = {
    actorRef: context.actorRef,
    argumentsDigest: `sha256:${sha256CanonicalJson(input.arguments)}`,
    targetKey: { ...input.key, version: input.version, bindingRevision: input.bindingRevision },
  };
  const started = await startCapabilityCallOffMain(owner, {
    ...actionHistory(context),
    callId,
    actionReceipt: baseReceipt,
    actionApprovalId,
    context: {
      workspaceId: input.workspaceId,
      authorityActor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(context.authentication === undefined ? {} : { authentication: context.authentication }),
      threadId: lineage?.threadId ?? context.actionAudit?.threadId ?? null,
      turnId: lineage?.turnId ?? context.actionAudit?.turnId ?? null,
      agentId: lineage && context.actorRef.kind === 'agent' ? context.actorRef.id : null,
      launchId: lineage?.launchId ?? null,
      packageSnapshotId: lineage?.packageSnapshotId ?? null,
      family: 'mcp',
      operation: 'action.call',
      capabilityId: `connector.${pin.key.entryId}.${pin.key.actionId}`,
      serviceRef: pin.key.entryId,
      redactionClass: 'metadata-only',
      requestId: input.requestId,
    },
  });
  if (!started.inserted) {
    throw new OperationError(
      'outcome_unknown',
      'A prior attempt already owns this requestId. Inspect current state before sending a new call.',
      409,
      { details: { capabilityCallId: started.id } }
    );
  }

  // The registered write refuses a losing success. Independently verify what was
  // stored for this request before reporting the outcome or releasing the reply.
  const finish = async (
    status: 'succeeded' | 'failed' | 'unknown',
    errorCode: string | null,
    actionReceipt?: ActionReceiptExtension
  ) => {
    const message =
      'The connector write outcome could not be confirmed. Inspect the external system before making a new request.';
    const details = { capabilityCallId: started.id };
    const now = new Date().toISOString();
    try {
      await finishCapabilityCallOffMain(owner, {
        callId: started.id,
        status,
        errorCode,
        ...(actionReceipt
          ? { actionReceipt, usage: { call: started, ...mcpToolContactUsage(now) } }
          : {}),
        now,
      });
      const stored = await findActionReceiptOffMain(owner, input.requestId);
      if (
        stored?.callId === started.id &&
        stored.status === status &&
        stored.errorCode === errorCode &&
        isDeepStrictEqual(stored.receipt, actionReceipt ?? baseReceipt)
      )
        return;
    } catch (error) {
      throw new OperationError('recovery_required', message, 409, { details, cause: error });
    }
    throw new OperationError('recovery_required', message, 409, { details, cause: undefined });
  };

  const inFlightKey = JSON.stringify([input.workspaceId, input.requestId]);
  activeWriteKeys.add(inFlightKey);
  let finishing = false;
  try {
    const exchangeFn = runtime.connectorExchange ?? globalThis.fetch;
    let exchangeEntered = false;
    const dispatched = await prepared.dispatch({
      secret: credentials.secret,
      signal: context.signal ?? new AbortController().signal,
      allowLoopbackForTest: runtime.allowLoopbackForTest,
      deferReleaseCheck: true,
      recheckAdmission,
      exchange: async (request) => {
        exchangeEntered = true;
        return await exchangeFn(request);
      },
    });
    if (exchangeEntered) await credentials.delivered();
    const jsonResult = toJsonValue(dispatched.result);
    const resultBytes = Buffer.byteLength(JSON.stringify(jsonResult), 'utf8');
    const finalReceipt: ActionReceiptExtension =
      resultBytes <= ACTION_RECEIPT_RESULT_MAX_BYTES
        ? { ...baseReceipt, result: jsonResult }
        : {
            ...baseReceipt,
            resultOmitted: true,
            resultOmittedReason: 'result_too_large',
          };
    // A lost finish answer cannot authorize another finish.
    finishing = true;
    await finish('succeeded', null, finalReceipt);
    context.actionAudit?.onWriteRecorded?.();
    // Independent disclosure recheck after recording the completed write receipt (Withdrawal rule).
    await context.recheckAdmission?.();
    return { result: jsonResult, externallyInfluenced: true };
  } catch (error) {
    if (finishing) throw error;
    const isPreconditionFailed =
      error instanceof GeneralConnectorCallError && error.outcome === 'precondition_failed';
    const isDeniedBeforeContact =
      error instanceof GeneralConnectorCallError &&
      error.stage === 'admission' &&
      error.outcome === 'denied';
    const terminalStatus = isPreconditionFailed || isDeniedBeforeContact ? 'failed' : 'unknown';
    const errorCode = isPreconditionFailed
      ? 'precondition_failed'
      : isDeniedBeforeContact
        ? 'not_found'
        : 'outcome_unknown';
    await finish(terminalStatus, errorCode);
    if (isPreconditionFailed) {
      throw new OperationError(
        'precondition_failed',
        'The outside system rejected the conditional write precondition. Inspect current state before retrying with a new requestId.',
        409,
        { details: { capabilityCallId: started.id }, cause: error }
      );
    }
    if (isDeniedBeforeContact) {
      throw new OperationError(
        'action_not_run',
        'The call did not run before contact failed. A new call needs a new requestId.',
        409,
        { cause: error }
      );
    }
    throw new OperationError(
      'outcome_unknown',
      'It is not known whether the external Action ran. Do not send it again under a new requestId.',
      409,
      { details: { capabilityCallId: started.id }, cause: error }
    );
  } finally {
    activeWriteKeys.delete(inFlightKey);
  }
}

async function executeLegacyConnectorRead(
  runtime: ExternalActionRuntime,
  pin: LegacyConnectorAction,
  input: OperationInput<'action.read'> & { readonly key: ConnectorKey },
  context: AdmittedOperationContext
): Promise<OperationOutput<'action.read'>> {
  const vault = runtime.vault!;

  let prepared: ReturnType<typeof prepareConnectorRead>;
  try {
    prepared = prepareConnectorRead(pin, input.arguments);
  } catch (error) {
    throw new OperationError('validation_failed', 'Invalid connector Action arguments.', 400, {
      cause: error,
    });
  }

  const owner = {
    scope: 'workspace' as const,
    dataRoot: runtime.dataRoot,
    workspaceId: input.workspaceId,
  };
  const started = await startCapabilityCallOffMain(owner, {
    callId: allocateEntityId('cap'),
    ...actionHistory(context),
    context: {
      workspaceId: input.workspaceId,
      authorityActor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(context.authentication === undefined ? {} : { authentication: context.authentication }),
      threadId: context.actionAudit?.threadId ?? null,
      turnId: context.actionAudit?.turnId ?? null,
      agentId: null,
      launchId: null,
      packageSnapshotId: null,
      family: 'mcp',
      operation: 'action.read',
      capabilityId: `connector.${pin.key.entryId}`,
      serviceRef: pin.key.entryId,
      redactionClass: 'metadata-only',
    },
  });

  /** Loads current allowed shop IDs off-Main, failing closed if binding, grants, or admission changed. */
  const refreshAllowedShopIds = async (): Promise<ReadonlySet<string> | null> => {
    try {
      await context.recheckAdmission?.();
      const catalog = await readServerCatalogOffMain(
        runtime.dataRoot,
        context.caller,
        context.signal,
        { confirmedTargetKinds: ['connector'] }
      );
      if (!actionRegistry.connectorStillBound(() => catalog, pin)) return null;
      if (!(await inspectServerConnectorGrants(runtime.dataRoot, vault, pin))) return null;
      const entry = catalog.connectors?.entries.find((item) => item.id === pin.key.entryId);
      const connection = entry?.binding?.connection;
      const shopIds =
        connection && !isGeneralConnectorConnection(connection) ? connection.shopIds : undefined;
      return shopIds ? new Set(shopIds) : null;
    } catch {
      return null;
    }
  };

  try {
    const credentials = await openConnectorActionCredentials(runtime.dataRoot, vault, {
      workspaceId: input.workspaceId,
      pin,
      callId: started.id,
      actor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    });

    let latestShopIds = await refreshAllowedShopIds();
    const exchangeFn = runtime.connectorExchange ?? globalThis.fetch;
    let exchangeEntered = false;
    const dispatched = await prepared.dispatch({
      appKey: credentials.appKey,
      secretKey: credentials.secretKey,
      signal: context.signal ?? new AbortController().signal,
      currentShopIds: () => latestShopIds,
      exchange: async (request) => {
        exchangeEntered = true;
        const response = await exchangeFn(request);
        // Refresh current shop audience, binding, and grants off-Main before disclosure release.
        latestShopIds = await refreshAllowedShopIds();
        return response;
      },
    });

    if (exchangeEntered) {
      await credentials.delivered();
    }
    const now = new Date().toISOString();
    await finishCapabilityCallOffMain(owner, {
      callId: started.id,
      status: 'succeeded',
      errorCode: null,
      usage: { call: started, ...mcpToolContactUsage(now) },
      now,
    });
    return { result: toJsonValue(dispatched.result), externallyInfluenced: true };
  } catch (error) {
    if (error instanceof ConnectorReadError) {
      await finishCapabilityCallOffMain(owner, {
        callId: started.id,
        status: error.outcome,
        errorCode: `connector_read_${error.outcome}`,
      }).catch(() => undefined);
      if (error.outcome === 'unknown') {
        throw new OperationError('outcome_unknown', error.message, 503, {
          details: { capabilityCallId: started.id, traceId: error.traceId },
          cause: error,
        });
      }
      if (error.outcome === 'denied') {
        throw new OperationError(
          'not_found',
          'Action not found. Search again for the Actions that you may call now.',
          404,
          { cause: error }
        );
      }
      throw new OperationError('connector_read_failed', error.message, 502, {
        details: { capabilityCallId: started.id, traceId: error.traceId },
        cause: error,
      });
    }
    logRedactedErrorCause('action.connector.read-failed', error, {});
    await finishCapabilityCallOffMain(owner, {
      callId: started.id,
      status: error instanceof OperationError && error.status === 404 ? 'denied' : 'failed',
      errorCode: error instanceof OperationError ? error.code : 'connector_read_failed',
    }).catch(() => undefined);
    if (error instanceof OperationError) throw error;
    throw new OperationError('connector_read_failed', 'Connector read failed.', 502, {
      cause: error,
    });
  }
}
