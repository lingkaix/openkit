import { createHash } from 'node:crypto';
import {
  ACTION_OPERATION_DEFINITIONS,
  isJsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationInput,
  type OperationView,
  operationMcpEligible,
} from '@openkit/app-api-schemas';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import {
  type ActionField,
  type ConnectorAction,
  ConnectorDeclarationSchema,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { canonicalJsonText } from '@openkit/protocol';
import { z } from 'zod';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function invalid(message: string): never {
  throw new z.ZodError([{ code: 'custom', message, path: ['declaration'] }]);
}

function checkField(field: ActionField, depth = 0): void {
  if (depth > 10) invalid('Action field nesting exceeds the limit.');
  switch (field.type) {
    case 'object': {
      if (
        Object.keys(field.properties).length > 128 ||
        field.required.some((name) => !Object.hasOwn(field.properties, name))
      )
        invalid('Invalid Action object fields.');
      for (const child of Object.values(field.properties)) checkField(child, depth + 1);
      break;
    }
    case 'array':
      checkField(field.items, depth + 1);
      break;
    case 'integer':
    case 'number':
      if (
        field.minimum > field.maximum ||
        (field.type === 'integer' &&
          (!Number.isSafeInteger(field.minimum) || !Number.isSafeInteger(field.maximum)))
      )
        invalid('Invalid Action number bounds.');
      break;
    case 'string':
      if (field.enum?.some((value) => value.length > field.maxLength))
        invalid('Invalid Action enum.');
      break;
  }
}

/** Compilation never resolves a grant, touches a network or mutates the declaration supplied by the caller. */
function compileConnector(input: unknown) {
  const declaration = ConnectorDeclarationSchema.parse(input);
  const bytes = canonicalJsonText(declaration);
  if (Buffer.byteLength(bytes) > 512 * 1024) invalid('Connector declaration exceeds the limit.');
  const ids = new Set<string>();
  for (const action of declaration.actions) {
    if (ids.has(action.id)) invalid('Duplicate Action identity.');
    ids.add(action.id);
    validateMapping(action);
  }
  return freeze({
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    declaration,
  });
}

/** Fresh scoped snapshots only. Policy and Vault eligibility are separate admission facts. */
function* connectorActions(
  catalog: ResourceCatalogDocument,
  scope: ResourceCatalogOwner,
  workspaceId: string
): Generator<ConnectorAction> {
  if (
    scope.kind !== catalog.scope ||
    (scope.kind === 'workspace' && scope.workspaceId !== workspaceId)
  )
    return;
  const group = catalog.connectors;
  if (!group) return;
  for (const entry of group.entries) {
    const binding = entry.binding;
    if (
      entry.removed ||
      !binding?.enabled ||
      !binding.connection.workspaceIds.includes(workspaceId)
    )
      continue;
    const selected = group.versions.find(
      (v) => v.entryId === entry.id && v.digest === entry.currentDigest
    );
    if (!selected) invalid('Missing selected connector version.');
    const { digest, declaration } = compileConnector(selected.declaration);
    if (digest !== entry.currentDigest) invalid('Connector content changed.');
    for (const action of declaration.actions) {
      yield freeze({
        key: {
          origin: 'connector' as const,
          scope: { ...scope },
          entryId: entry.id,
          actionId: action.id,
        },
        workspaceId,
        version: digest,
        bindingRevision: binding.revision,
        connection: structuredClone(binding.connection),
        // All supported responses are Workspace business data, even with public display fields.
        dataClass: 'workspace' as const,
        authentication: declaration.authentication,
        action,
      });
    }
  }
}

function resolveConnectorAction(
  load: (scope: ResourceCatalogOwner) => ResourceCatalogDocument,
  pin: OperationInput<'action.describe'>
) {
  const { key } = pin;
  if (
    key.origin !== 'connector' ||
    (key.scope.kind === 'workspace' && key.scope.workspaceId !== pin.workspaceId)
  )
    return null;
  for (const candidate of connectorActions(load(key.scope), key.scope, pin.workspaceId)) {
    if (
      candidate.key.entryId === key.entryId &&
      candidate.key.actionId === key.actionId &&
      candidate.version === pin.version &&
      candidate.bindingRevision === pin.bindingRevision
    )
      return candidate;
  }
  return null;
}

/** Selection alone never retargets an admitted call. A changed binding or withdrawal stops it. */
function connectorStillBound(
  load: (scope: ResourceCatalogOwner) => ResourceCatalogDocument,
  pin: ConnectorAction
): boolean {
  const catalog = load(pin.key.scope);
  const entry = catalog.connectors?.entries.find((item) => item.id === pin.key.entryId);
  return (
    catalog.scope === pin.key.scope.kind &&
    !!entry &&
    !entry.removed &&
    !!entry.binding?.enabled &&
    entry.binding.revision === pin.bindingRevision &&
    canonicalJsonText(entry.binding.connection) === canonicalJsonText(pin.connection)
  );
}

/** Combine eligible static definitions and current Workspace Actions before filtering. */
function* operationView<T extends { key: { origin: 'connector' | 'app' } }>(
  actions: Iterable<T>,
  visible: (entry: OperationView<T>) => boolean,
  includeCore = true
): Generator<OperationView<T>> {
  if (includeCore)
    for (const [id, definition] of Object.entries(OPERATION_DEFINITIONS)) {
      if (
        !isJsonOperationId(id) ||
        Object.hasOwn(ACTION_OPERATION_DEFINITIONS, id) ||
        !operationMcpEligible(definition) ||
        !definition.credentials.some((credential) => credential === 'user-bearer')
      )
        continue;
      const entry = { origin: 'core' as const, id, definition };
      if (visible(entry)) yield entry;
    }
  for (const descriptor of actions) {
    const entry = { origin: descriptor.key.origin, descriptor };
    if (visible(entry)) yield entry;
  }
}

/** The scoped catalog binds these operations to its authoritative reader and publisher. */
export const actionRegistry = {
  compileConnector,
  connectorActions,
  resolveConnectorAction,
  connectorStillBound,
  operationView,
};
