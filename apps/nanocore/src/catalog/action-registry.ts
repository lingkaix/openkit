import { createHash } from 'node:crypto';
import type { OperationInput } from '@openkit/app-api-schemas';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import {
  type ActionField,
  type ConnectorAction,
  ConnectorDeclarationSchema,
  isGeneralConnectorConnection,
  isGeneralConnectorDeclaration,
  type LegacyConnectorDeclaration,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { canonicalJsonText } from '@openkit/protocol';
import { z } from 'zod';
import { connectorEndpoint } from './action-http.js';
import { compileGeneralConnector } from './connector-compiler.js';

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

function validateMapping(action: LegacyConnectorDeclaration['actions'][number]) {
  checkField(action.input);
  checkField(action.output);
  const { body, path, response } = action.http;
  const endpoint = connectorEndpoint(path);
  if (!Object.keys(action.output.properties).length || response !== endpoint.response)
    invalid('Missing output projection or incompatible business envelope.');
  if (body.corporationId?.from !== 'connection') invalid('Missing trusted account.');
  const used = new Set<string>();
  for (const [name, source] of Object.entries(body)) {
    if (source.from === 'input') {
      if (!Object.hasOwn(action.input.properties, source.field) || used.has(source.field))
        invalid('Invalid or ambiguous input mapping.');
      used.add(source.field);
    }
    if (source.from === 'connection' && name !== 'corporationId')
      invalid('Invalid Connection mapping.');
  }
  if (
    Object.keys(action.input.properties).some((name) => !used.has(name)) ||
    Object.hasOwn(action.input.properties, 'corporationId')
  )
    invalid('Unused input or account override.');
  for (const target of action.targets) {
    const source = body[target];
    if (
      !source ||
      source.from === 'constant' ||
      (source.from === 'input' && !action.input.required.includes(source.field))
    )
      invalid('Target must identify an exact required field or account.');
  }
  const requiredInput = (name: string) => {
    const mapping = body[name];
    if (mapping?.from !== 'input' || !action.input.required.includes(mapping.field))
      invalid('Missing required request field.');
    return action.input.properties[mapping.field]!;
  };
  if (response === 'report') {
    const shops = requiredInput('shopIds');
    if (
      shops.type !== 'array' ||
      shops.items.type !== 'string' ||
      requiredInput('businessDate').type !== 'string' ||
      requiredInput('currency').type !== 'string' ||
      requiredInput('page').type !== 'object'
    )
      invalid('Report requires shops, a business date, currency and pagination.');
    if (endpoint.kind === 'dishes' && requiredInput('itemTypes').type !== 'array')
      invalid('Dish report requires item types.');
  } else if (endpoint.kind !== 'shops') {
    if (requiredInput('shopId').type !== 'string') invalid('Missing shop identifier.');
    if (endpoint.kind === 'stock') {
      if (requiredInput('sizeUIDs').type !== 'array') invalid('Stock requires size identifiers.');
    } else if (body.channelType?.from !== 'constant' || body.channelType.value !== 'POS')
      invalid('Menu channel must be fixed to POS.');
  }
  if (!action.targets.includes(endpoint.target)) invalid('Missing shop or group selector.');
}

/** Compilation never resolves a grant, touches a network or mutates the declaration supplied by the caller. */
function compileConnector(input: unknown) {
  const declaration = ConnectorDeclarationSchema.parse(input);
  if (isGeneralConnectorDeclaration(declaration)) {
    const compiled = compileGeneralConnector(declaration);
    return freeze({
      digest: compiled.digest,
      declaration: compiled.declaration,
    });
  }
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
    if (isGeneralConnectorDeclaration(declaration)) {
      if (!isGeneralConnectorConnection(binding.connection)) {
        invalid('General connector declaration requires a general connector connection.');
      }
      for (const action of declaration.actions) {
        yield freeze({
          kind: 'http-openapi' as const,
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
          dataClass: action.dataClass,
          authentication: declaration.authentication,
          connectionFields: declaration.connectionFields ?? [],
          action,
        });
      }
      continue;
    }
    if (isGeneralConnectorConnection(binding.connection)) {
      invalid('Legacy connector declaration requires a legacy connector connection.');
    }
    for (const action of declaration.actions) {
      yield freeze({
        kind: 'http' as const,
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
    entry.currentDigest === pin.version &&
    !!entry.binding?.enabled &&
    entry.binding.revision === pin.bindingRevision &&
    canonicalJsonText(entry.binding.connection) === canonicalJsonText(pin.connection)
  );
}

/** The scoped catalog binds these operations to its authoritative reader and publisher. */
export const actionRegistry = {
  compileConnector,
  connectorActions,
  resolveConnectorAction,
  connectorStillBound,
};
