import { createHash, randomUUID } from 'node:crypto';
import {
  isNonPublicWorkerSandboxNetworkHost,
  mcpCatalogContainsRawSecret,
} from '@openkit/config-schema';
import {
  type ConnectorAction,
  type ConnectorActionDeclaration,
  type ConnectorAuth,
  type ConnectorConditionalWrite,
  type ConnectorConnection,
  type ConnectorDeclaration,
  ConnectorDeclarationSchema,
  ConnectorEndpointSchema,
  ConnectorIdSchema,
  type ConnectorSuccessRule,
  type StrictJsonSchema,
  type StrictJsonSchemaObject,
} from '@openkit/config-schema/action-declaration';
import type { ConfigReadSet } from '@openkit/config-schema/config-identity';
import { canonicalJsonText, compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import type { AffectedRestrictionSummary } from './restriction-hold.js';

const WIRE_LIMIT_BYTES = 512 * 1024;
const VERSION_HEADER_VALUE = /^[A-Za-z0-9._-]{1,64}$/;
const EXTRA_SECRET_PATTERNS = [
  /(^|[^A-Za-z0-9_])(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_-]{8,}|gho_[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|okt_[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|SG\.[A-Za-z0-9_-]{8,}|pat-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16})/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function containsRecognizableSecret(value: unknown): boolean {
  if (mcpCatalogContainsRawSecret(value)) return true;
  if (typeof value === 'string') return EXTRA_SECRET_PATTERNS.some((re) => re.test(value));
  if (Array.isArray(value)) return value.some(containsRecognizableSecret);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).some(containsRecognizableSecret);
}

function invalid(message: string, path: (string | number)[] = ['declaration']): never {
  throw new z.ZodError([{ code: 'custom', message, path }]);
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function isConstSchema(
  schema: StrictJsonSchema
): schema is Extract<StrictJsonSchema, { readonly const: string | number | boolean }> {
  return 'const' in schema && schema.const !== undefined;
}

function isConnectionFieldRef(
  schema: StrictJsonSchema
): schema is Extract<StrictJsonSchema, { readonly connectionField: string }> {
  return 'connectionField' in schema;
}

/** JSON Schema maxLength counts Unicode code points. Stop at the first excess point. */
function exceedsMaxLength(value: string, maximum: number): boolean {
  let count = 0;
  for (const _ of value) {
    if (++count > maximum) return true;
  }
  return false;
}

function validateStrictSchemaBounds(schema: StrictJsonSchema, depth = 0): void {
  if (depth > 10) invalid('Action JSON Schema nesting exceeds the limit.');
  if (isConnectionFieldRef(schema)) return;
  if ('type' in schema) {
    if (schema.type === 'object') {
      const keys = Object.keys(schema.properties);
      if (keys.length > 128) invalid('Action object schema exceeds property limit.');
      if (schema.required?.some((name) => !Object.hasOwn(schema.properties, name))) {
        invalid('Required property missing from object schema properties.');
      }
      for (const child of Object.values(schema.properties)) {
        validateStrictSchemaBounds(child, depth + 1);
      }
      return;
    }
    if (schema.type === 'array') {
      validateStrictSchemaBounds(schema.items, depth + 1);
      return;
    }
    if (schema.type === 'number' || schema.type === 'integer') {
      if (
        schema.minimum > schema.maximum ||
        (schema.type === 'integer' &&
          (!Number.isSafeInteger(schema.minimum) || !Number.isSafeInteger(schema.maximum)))
      ) {
        invalid('Invalid number bounds in JSON Schema.');
      }
      if (
        schema.const !== undefined &&
        (schema.const < schema.minimum ||
          schema.const > schema.maximum ||
          (schema.type === 'integer' && !Number.isSafeInteger(schema.const)))
      ) {
        invalid('Constant number falls outside schema bounds.');
      }
      return;
    }
    if (schema.type === 'string') {
      if (schema.enum?.some((v) => exceedsMaxLength(v, schema.maxLength))) {
        invalid('String enum member exceeds maxLength.');
      }
      if (schema.const !== undefined) {
        if (exceedsMaxLength(schema.const, schema.maxLength))
          invalid('Constant string exceeds maxLength.');
        if (schema.enum && !schema.enum.includes(schema.const)) {
          invalid('Constant string is not in enum.');
        }
      }
    }
  }
}

export interface CompiledConstantBinding {
  readonly place: 'path' | 'query' | 'header' | 'body';
  readonly name: string;
  readonly value: string | number | boolean;
}

export interface CompiledConnectionBinding {
  readonly place: 'path' | 'query' | 'header' | 'body';
  readonly name: string;
  readonly connectionField: string;
}

export interface CompiledVersionHeader {
  readonly name: string;
  readonly value: string;
}

export interface CompiledCallerInputField {
  readonly place: 'path' | 'query' | 'header' | 'body';
  readonly name: string;
  readonly required: boolean;
  readonly schema: Record<string, unknown>;
}

export interface CompiledConnectorAction {
  readonly id: string;
  readonly purpose: string;
  readonly purposeUntrusted: true;
  readonly effect: 'read' | 'write';
  readonly objectType: string;
  readonly objectTypeAuthorStated: true;
  readonly dataClass: 'public' | 'workspace';
  readonly method: ConnectorActionDeclaration['openapi']['method'];
  readonly path: string;
  readonly targets: readonly string[];
  readonly constants: readonly CompiledConstantBinding[];
  readonly connectionBindings: readonly CompiledConnectionBinding[];
  readonly versionHeaders: readonly CompiledVersionHeader[];
  readonly callerInputs: readonly CompiledCallerInputField[];
  readonly bodyContentType: 'application/json' | 'application/x-www-form-urlencoded' | null;
  readonly callerInputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
  readonly successStatuses: readonly number[];
  readonly emptyBody: boolean;
  readonly successRule: ConnectorSuccessRule | null;
  readonly conditionalWrite: ConnectorConditionalWrite | null;
  readonly secretPlacement:
    | { readonly kind: 'none' }
    | { readonly kind: 'header'; readonly headerName: string; readonly scheme: 'bearer' | 'raw' };
  readonly summary: string;
}

export interface CompiledConnector {
  readonly digest: string;
  readonly declaration: ConnectorDeclaration;
  readonly actions: readonly CompiledConnectorAction[];
}

function extractPathPlaceholders(path: string): string[] {
  const names: string[] = [];
  for (const match of path.matchAll(/\{([^}]+)\}/g)) {
    const param = match[1]!;
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(param)) {
      invalid(`Invalid path placeholder name: ${param}`);
    }
    names.push(param);
  }
  if (new Set(names).size !== names.length) {
    invalid('Duplicate placeholder in OpenAPI path.');
  }
  return names;
}

function toPublicJsonSchema(
  schema: StrictJsonSchema,
  role: 'input' | 'output'
): Record<string, unknown> | null {
  if (isConnectionFieldRef(schema)) return null;
  if (isConstSchema(schema)) return role === 'output' ? { ...schema } : null;
  if ('type' in schema) {
    if (schema.type === 'object') {
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, child] of Object.entries(schema.properties)) {
        const publicChild = toPublicJsonSchema(child, role);
        if (publicChild !== null) {
          properties[key] = publicChild;
          if (schema.required?.includes(key)) required.push(key);
        }
      }
      return {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
        ...(schema.description ? { description: schema.description } : {}),
      };
    }
    if (schema.type === 'array') {
      const items = toPublicJsonSchema(schema.items, role);
      if (items === null) invalid('Array items cannot be pure const or connectionField.');
      return {
        type: 'array',
        maxItems: schema.maxItems,
        items,
        ...(schema.description ? { description: schema.description } : {}),
      };
    }
    return { ...schema };
  }
  return null;
}

function collectBodyBindings(
  schema: StrictJsonSchemaObject,
  prefix: string,
  constants: CompiledConstantBinding[],
  connectionBindings: CompiledConnectionBinding[],
  callerInputs: CompiledCallerInputField[],
  connectionFieldNames: ReadonlySet<string>,
  flatOnly: boolean
): void {
  for (const [key, child] of Object.entries(schema.properties)) {
    const fullName = prefix ? `${prefix}.${key}` : key;
    if (isConnectionFieldRef(child)) {
      if (!connectionFieldNames.has(child.connectionField)) {
        invalid(`Unknown connectionField referenced in body: ${child.connectionField}`);
      }
      connectionBindings.push({
        place: 'body',
        name: fullName,
        connectionField: child.connectionField,
      });
      continue;
    }
    if (isConstSchema(child)) {
      constants.push({ place: 'body', name: fullName, value: child.const });
      continue;
    }
    if ('type' in child && (child.type === 'object' || child.type === 'array')) {
      if (flatOnly) {
        invalid(`Form body requires flat scalar fields only: ${fullName}`);
      }
      if (child.type === 'object') {
        collectBodyBindings(
          child,
          fullName,
          constants,
          connectionBindings,
          callerInputs,
          connectionFieldNames,
          false
        );
      }
    }
    const pub = toPublicJsonSchema(child, 'input');
    if (pub !== null) {
      callerInputs.push({
        place: 'body',
        name: fullName,
        required: schema.required?.includes(key) ?? false,
        schema: pub,
      });
    }
  }
}

function compileSingleAction(
  action: ConnectorActionDeclaration,
  auth: ConnectorAuth,
  connectionFieldNames: ReadonlySet<string>,
  retained: boolean
): CompiledConnectorAction {
  const { openapi } = action;
  const constants: CompiledConstantBinding[] = [];
  const connectionBindings: CompiledConnectionBinding[] = [];
  const versionHeaders: CompiledVersionHeader[] = [];
  const callerInputs: CompiledCallerInputField[] = [];
  const callerInputProperties: Record<string, unknown> = {};
  const callerInputRequired: string[] = [];
  const reservedCallerNames = new Set<string>();
  const targetCandidates = new Set<string>();

  const placeholders = extractPathPlaceholders(openapi.path);
  const params = openapi.parameters ?? [];
  const seenHeaders = new Set<string>();
  const authHeaderLower = auth.kind === 'header' ? auth.headerName.toLowerCase() : null;
  const declaredPathParams = new Set<string>();

  for (const param of params) {
    validateStrictSchemaBounds(param.schema);
    if (param.in === 'path') {
      if (!placeholders.includes(param.name)) {
        invalid(`Path parameter ${param.name} does not match a placeholder in ${openapi.path}.`);
      }
      if (param.required === false) {
        invalid(`Path parameter ${param.name} must be required.`);
      }
      declaredPathParams.add(param.name);
      if (isConnectionFieldRef(param.schema)) {
        if (!connectionFieldNames.has(param.schema.connectionField)) {
          invalid(`Unknown connectionField in path parameter: ${param.schema.connectionField}`);
        }
        connectionBindings.push({
          place: 'path',
          name: param.name,
          connectionField: param.schema.connectionField,
        });
        reservedCallerNames.add(param.name);
        targetCandidates.add(param.name);
        targetCandidates.add(param.schema.connectionField);
      } else if (isConstSchema(param.schema)) {
        constants.push({ place: 'path', name: param.name, value: param.schema.const });
        reservedCallerNames.add(param.name);
        targetCandidates.add(param.name);
      } else {
        const pub = toPublicJsonSchema(param.schema, 'input');
        if (!pub) invalid(`Invalid path parameter schema: ${param.name}`);
        if (Object.hasOwn(callerInputProperties, param.name)) {
          invalid(`Duplicate caller input name: ${param.name}`);
        }
        callerInputProperties[param.name] = pub;
        callerInputRequired.push(param.name);
        callerInputs.push({ place: 'path', name: param.name, required: true, schema: pub });
        targetCandidates.add(param.name);
      }
    } else if (param.in === 'query') {
      if (isConnectionFieldRef(param.schema)) {
        if (!connectionFieldNames.has(param.schema.connectionField)) {
          invalid(`Unknown connectionField in query parameter: ${param.schema.connectionField}`);
        }
        connectionBindings.push({
          place: 'query',
          name: param.name,
          connectionField: param.schema.connectionField,
        });
        reservedCallerNames.add(param.name);
        targetCandidates.add(param.name);
        targetCandidates.add(param.schema.connectionField);
      } else if (isConstSchema(param.schema)) {
        constants.push({ place: 'query', name: param.name, value: param.schema.const });
        reservedCallerNames.add(param.name);
        targetCandidates.add(param.name);
      } else {
        const pub = toPublicJsonSchema(param.schema, 'input');
        if (!pub) invalid(`Invalid query parameter schema: ${param.name}`);
        if (Object.hasOwn(callerInputProperties, param.name)) {
          invalid(`Duplicate caller input name: ${param.name}`);
        }
        const isReq = param.required === true;
        callerInputProperties[param.name] = pub;
        if (isReq) {
          callerInputRequired.push(param.name);
          targetCandidates.add(param.name);
        }
        callerInputs.push({ place: 'query', name: param.name, required: isReq, schema: pub });
      }
    } else if (param.in === 'header') {
      const lower = param.name.toLowerCase();
      if (seenHeaders.has(lower)) {
        invalid(`Duplicate header parameter: ${param.name}`);
      }
      if (lower === authHeaderLower || lower === 'content-type' || lower === 'host') {
        invalid(`Header parameter ${param.name} collides with Core or authentication headers.`);
      }
      seenHeaders.add(lower);
      if (isConnectionFieldRef(param.schema)) {
        if (!connectionFieldNames.has(param.schema.connectionField)) {
          invalid(`Unknown connectionField in header parameter: ${param.schema.connectionField}`);
        }
        connectionBindings.push({
          place: 'header',
          name: param.name,
          connectionField: param.schema.connectionField,
        });
        targetCandidates.add(param.schema.connectionField);
      } else if (isConstSchema(param.schema)) {
        // Answer §9: only version headers ending in "version" with short safe constant value.
        if (!lower.endsWith('version')) {
          invalid(
            `Constant header ${param.name} is refused: only interface version headers ending in "version" are allowed.`
          );
        }
        if (
          typeof param.schema.const !== 'string' ||
          !VERSION_HEADER_VALUE.test(param.schema.const)
        ) {
          invalid(`Version header ${param.name} requires a short alphanumeric/._- constant value.`);
        }
        versionHeaders.push({ name: param.name, value: param.schema.const });
        constants.push({ place: 'header', name: param.name, value: param.schema.const });
      } else {
        invalid(
          `Header parameter ${param.name} must be a fixed interface version header or a connectionField binding.`
        );
      }
    }
  }

  for (const placeholder of placeholders) {
    if (!declaredPathParams.has(placeholder)) {
      invalid(`Path placeholder {${placeholder}} has no matching path parameter.`);
    }
  }

  if (openapi.requestBody) {
    if (openapi.method === 'GET' || openapi.method === 'DELETE') {
      invalid(`${openapi.method} Action cannot declare a requestBody.`);
    }
    validateStrictSchemaBounds(openapi.requestBody.schema);
    const flatOnly = openapi.requestBody.contentType === 'application/x-www-form-urlencoded';
    const bodyConstantsBefore = constants.length;
    const bodyConnBefore = connectionBindings.length;
    const bodyInputsBefore = callerInputs.length;
    collectBodyBindings(
      openapi.requestBody.schema,
      '',
      constants,
      connectionBindings,
      callerInputs,
      connectionFieldNames,
      flatOnly
    );
    for (let i = bodyConstantsBefore; i < constants.length; i++) {
      const c = constants[i]!;
      reservedCallerNames.add(c.name);
      targetCandidates.add(c.name);
    }
    for (let i = bodyConnBefore; i < connectionBindings.length; i++) {
      const cb = connectionBindings[i]!;
      reservedCallerNames.add(cb.name);
      targetCandidates.add(cb.name);
      targetCandidates.add(cb.connectionField);
    }
    // Expose top-level caller-supplied body fields on callerInputSchema (without const/connectionField).
    const pubBody = toPublicJsonSchema(openapi.requestBody.schema, 'input');
    if (pubBody && typeof pubBody.properties === 'object' && pubBody.properties !== null) {
      const pubProps = pubBody.properties as Record<string, unknown>;
      const pubReq = (pubBody.required as string[] | undefined) ?? [];
      for (const [propName, propSchema] of Object.entries(pubProps)) {
        if (Object.hasOwn(callerInputProperties, propName) || reservedCallerNames.has(propName)) {
          invalid(`Request body property ${propName} collides with another input or fixed value.`);
        }
        callerInputProperties[propName] = propSchema;
        if (pubReq.includes(propName)) {
          callerInputRequired.push(propName);
          targetCandidates.add(propName);
        }
      }
    }
    void bodyInputsBefore;
  }

  if (openapi.conditionalWrite) {
    if (action.effect !== 'write') {
      invalid('conditionalWrite is allowed only on write Actions.');
    }
    if (openapi.conditionalWrite.kind === 'header') {
      const fieldName = openapi.conditionalWrite.inputField;
      const header = openapi.conditionalWrite.name.toLowerCase();
      if (!retained && (seenHeaders.has(header) || header === authHeaderLower))
        invalid('Conditional write header collides with another header.');
      if (Object.hasOwn(callerInputProperties, fieldName) || reservedCallerNames.has(fieldName)) {
        invalid(`Conditional write inputField ${fieldName} collides with another input.`);
      }
      const condSchema = { type: 'string', maxLength: 256 };
      callerInputProperties[fieldName] = condSchema;
      callerInputRequired.push(fieldName);
      callerInputs.push({
        place: 'header',
        name: openapi.conditionalWrite.name,
        required: true,
        schema: condSchema,
      });
    } else if (!retained || !Object.hasOwn(callerInputProperties, openapi.conditionalWrite.field)) {
      invalid(
        'A body-field does not establish outside conditional write enforcement. Use an HTTP precondition.'
      );
    }
  }

  if (openapi.response.emptyBody) {
    if (openapi.response.schema !== undefined || openapi.response.successRule !== undefined) {
      invalid('An emptyBody response cannot declare a response schema or successRule.');
    }
  } else {
    if (!openapi.response.schema) {
      invalid('Non-empty response must declare a strict JSON Schema.');
    }
    validateStrictSchemaBounds(openapi.response.schema);
  }

  for (const target of action.targets) {
    if (!targetCandidates.has(target) && !connectionFieldNames.has(target)) {
      invalid(`Target "${target}" must identify a required input, connectionField, or constant.`);
    }
  }

  const outputSchema = openapi.response.schema
    ? toPublicJsonSchema(openapi.response.schema, 'output')
    : null;
  const callerInputSchema = {
    type: 'object',
    properties: callerInputProperties,
    required: callerInputRequired,
    additionalProperties: false,
  };
  const secretSummary =
    auth.kind === 'none'
      ? 'no secret'
      : auth.scheme === 'bearer'
        ? `Bearer secret in ${auth.headerName}`
        : `secret in ${auth.headerName}`;
  const summary = `${action.effect.toUpperCase()} ${openapi.method} ${openapi.path} (${secretSummary}; targets: ${action.targets.join(', ')})`;

  return {
    id: action.id,
    purpose: action.purpose,
    purposeUntrusted: true,
    effect: action.effect,
    objectType: action.objectType,
    objectTypeAuthorStated: true,
    dataClass: action.dataClass,
    method: openapi.method,
    path: openapi.path,
    targets: [...action.targets],
    constants,
    connectionBindings,
    versionHeaders,
    callerInputs,
    bodyContentType: openapi.requestBody?.contentType ?? null,
    callerInputSchema,
    outputSchema,
    successStatuses: [...openapi.response.successStatus],
    emptyBody: openapi.response.emptyBody === true,
    successRule: openapi.response.successRule ?? null,
    conditionalWrite: openapi.conditionalWrite ?? null,
    secretPlacement:
      auth.kind === 'none'
        ? { kind: 'none' }
        : { kind: 'header', headerName: auth.headerName, scheme: auth.scheme },
    summary,
  };
}

/** Compiles and strictly validates an OpenAPI-subset HTTP connector declaration as data. */
export function compileConnectorDeclaration(input: unknown): CompiledConnector {
  return compileDeclaration(input, false);
}

/** Verify historical catalog bytes without making retired conditions executable. */
export function retainedConnectorDigest(input: unknown): string {
  return compileDeclaration(input, true).digest;
}

function compileDeclaration(input: unknown, retained: boolean): CompiledConnector {
  const declaration = ConnectorDeclarationSchema.parse(input);
  const bytes = canonicalJsonText(declaration);
  if (Buffer.byteLength(bytes, 'utf8') > WIRE_LIMIT_BYTES) {
    invalid('Connector declaration exceeds the 512 KiB limit.');
  }
  if (containsRecognizableSecret(declaration)) {
    invalid('Connector declaration must not contain recognizable raw secret values.');
  }
  const connectionFieldNames = new Set<string>();
  for (const cf of declaration.connectionFields ?? []) {
    if (connectionFieldNames.has(cf.name)) {
      invalid(`Duplicate connectionField: ${cf.name}`);
    }
    connectionFieldNames.add(cf.name);
  }
  const ids = new Set<string>();
  const compiledActions: CompiledConnectorAction[] = [];
  for (const action of declaration.actions) {
    if (ids.has(action.id)) invalid(`Duplicate Action identity: ${action.id}`);
    ids.add(action.id);
    compiledActions.push(
      compileSingleAction(action, declaration.authentication, connectionFieldNames, retained)
    );
  }
  const digest = `sha256:${createHash('sha256').update(bytes, 'utf8').digest('hex')}`;
  return freeze({ digest, declaration, actions: compiledActions });
}

/** Canonical digest of a connector proposal covering entryId, proposed HTTPS endpoint, and declaration. */
export function computeConnectorProposalDigest(input: {
  readonly entryId: string;
  readonly endpoint: string;
  readonly declaration: ConnectorDeclaration;
}): string {
  return `sha256:${sha256CanonicalJson({
    entryId: input.entryId,
    endpoint: input.endpoint,
    declaration: input.declaration,
  })}`;
}

export interface ActionPreviewDiff {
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

export interface ActivationStepStatus {
  readonly step: 'stage' | 'secret' | 'grant' | 'select';
  readonly status: 'pending' | 'committed' | 'stale';
  readonly requestId?: string | undefined;
  readonly detail?: string | undefined;
}

export interface UsableGrantStatus {
  readonly audience: 'people' | 'workers';
  readonly field: string;
  readonly grantId: string | null;
  readonly referenceId: string | null;
  readonly secretVersion: number | null;
  readonly usable: boolean;
  readonly reason: string;
}

export interface ConnectorProposalPreview {
  readonly proposalDigest: string;
  readonly declarationDigest: string;
  readonly entryId: string;
  readonly endpoint: string;
  readonly authentication: ConnectorAuth;
  readonly readSet: ConfigReadSet | null;
  readonly catalogRevision: number | null;
  readonly policyWrites: number | null;
  readonly summary: string;
  readonly actions: readonly (CompiledConnectorAction & { readonly resolvedUrlTemplate: string })[];
  readonly versionHeadersToConfirm: readonly {
    readonly actionId: string;
    readonly name: string;
    readonly value: string;
    readonly endpoint: string;
  }[];
  readonly currentSelection: {
    readonly versionDigest: string;
    readonly bindingRevision: number;
    readonly endpoint: string;
    readonly accountId: string;
    readonly audiences: { readonly people: boolean; readonly workers: boolean };
  } | null;
  readonly diff: readonly ActionPreviewDiff[];
  readonly affectedRestrictions: readonly AffectedRestrictionSummary[];
  readonly selectionHeld: boolean;
  readonly usableGrants: readonly UsableGrantStatus[];
  readonly activationSteps: readonly ActivationStepStatus[];
  readonly reviewChecks: readonly string[];
}

function diffCompiledActions(
  beforeActions: readonly CompiledConnectorAction[],
  afterActions: readonly CompiledConnectorAction[]
): ActionPreviewDiff[] {
  const beforeMap = new Map(beforeActions.map((a) => [a.id, a]));
  const afterMap = new Map(afterActions.map((a) => [a.id, a]));
  const allIds = [...new Set([...afterMap.keys(), ...beforeMap.keys()])];
  const diffs: ActionPreviewDiff[] = [];
  for (const id of allIds) {
    const before = beforeMap.get(id);
    const after = afterMap.get(id);
    if (!before && after) {
      diffs.push({ actionId: id, change: 'added', changedFields: ['action'], constantDiffs: [] });
      continue;
    }
    if (before && !after) {
      diffs.push({ actionId: id, change: 'removed', changedFields: ['action'], constantDiffs: [] });
      continue;
    }
    if (!before || !after) continue;
    const changedFields: string[] = [];
    const fieldsToCompare = [
      'effect',
      'method',
      'path',
      'targets',
      'connectionBindings',
      'versionHeaders',
      'bodyContentType',
      'callerInputSchema',
      'outputSchema',
      'successStatuses',
      'emptyBody',
      'successRule',
      'conditionalWrite',
      'secretPlacement',
    ] as const;
    for (const key of fieldsToCompare) {
      if (canonicalJsonText(before[key]) !== canonicalJsonText(after[key])) {
        changedFields.push(key);
      }
    }
    const beforeConst = new Map(before.constants.map((c) => [`${c.place}:${c.name}`, c]));
    const afterConst = new Map(after.constants.map((c) => [`${c.place}:${c.name}`, c]));
    const constantDiffs: ActionPreviewDiff['constantDiffs'][number][] = [];
    for (const key of new Set([...beforeConst.keys(), ...afterConst.keys()])) {
      const b = beforeConst.get(key);
      const a = afterConst.get(key);
      if (b?.value !== a?.value) {
        constantDiffs.push({
          place: (a ?? b)!.place,
          name: (a ?? b)!.name,
          before: b?.value ?? null,
          after: a?.value ?? null,
        });
      }
    }
    if (constantDiffs.length > 0) changedFields.push('constants');
    diffs.push({
      actionId: id,
      change: changedFields.length > 0 ? 'changed' : 'unchanged',
      changedFields,
      constantDiffs,
    });
  }
  return diffs;
}

/**
 * Pure, zero-contact, zero-persistence, zero-grant proposal check returning Core's compiled preview
 * (writes first, exact constants, schemas, version headers, diffs, restriction holds, grants, steps).
 */
export function checkConnectorProposal(input: {
  readonly entryId: string;
  readonly endpoint: string;
  readonly declaration: unknown;
  readonly allowLoopbackForTest?: boolean | undefined;
  readonly readSet?: ConfigReadSet | undefined;
  readonly catalogRevision?: number | null | undefined;
  readonly policyWrites?: number | null | undefined;
  readonly currentSelection?:
    | {
        readonly versionDigest: string;
        readonly bindingRevision: number;
        readonly endpoint: string;
        readonly accountId: string;
        readonly audiences: { readonly people: boolean; readonly workers: boolean };
        readonly declaration: ConnectorDeclaration;
      }
    | null
    | undefined;
  readonly affectedRestrictions?: readonly AffectedRestrictionSummary[] | undefined;
  readonly usableGrants?: readonly UsableGrantStatus[] | undefined;
  readonly activationSteps?: readonly ActivationStepStatus[] | undefined;
}): ConnectorProposalPreview {
  const entryId = ConnectorIdSchema.parse(input.entryId);
  const endpoint = ConnectorEndpointSchema.parse(input.endpoint);
  const parsedUrl = new URL(endpoint);
  if (!input.allowLoopbackForTest && isNonPublicWorkerSandboxNetworkHost(parsedUrl.hostname)) {
    invalid('Connector endpoint must target a public HTTPS host.', ['endpoint']);
  }
  const compiled = compileConnectorDeclaration(input.declaration);
  const proposalDigest = computeConnectorProposalDigest({
    entryId,
    endpoint,
    declaration: compiled.declaration,
  });

  // Sort writes first so reviewers judge mutating Actions before reads (Design §4.5).
  const sortedActions = [...compiled.actions].sort((a, b) => {
    if (a.effect !== b.effect) return a.effect === 'write' ? -1 : 1;
    return compareCodeUnits(a.id, b.id);
  });

  const trimmedBase = endpoint.replace(/\/+$/, '');
  const actions = sortedActions.map((action) => ({
    ...action,
    resolvedUrlTemplate: `${trimmedBase}${action.path}`,
  }));

  const versionHeadersToConfirm = actions.flatMap((action) =>
    action.versionHeaders.map((h) => ({
      actionId: action.id,
      name: h.name,
      value: h.value,
      endpoint,
    }))
  );

  const previousCompiled = input.currentSelection
    ? compileConnectorDeclaration(input.currentSelection.declaration)
    : null;
  const diff = previousCompiled
    ? diffCompiledActions(previousCompiled.actions, compiled.actions)
    : [];

  const writeCount = actions.filter((a) => a.effect === 'write').length;
  const readCount = actions.length - writeCount;
  const affectedRestrictions = input.affectedRestrictions ?? [];
  const selectionHeld = affectedRestrictions.some((r) => r.holdsSelection);

  const reviewChecks = [
    `Compare endpoint ${endpoint} against an independent vendor source before entering any secret.`,
    ...(readCount > 0
      ? [
          'Verify in vendor documentation that every Action marked read performs no outside state change.',
        ]
      : []),
    ...(versionHeadersToConfirm.length > 0
      ? [
          'Confirm each declared version header selects only the vendor API version at this destination.',
        ]
      : []),
  ];

  return {
    proposalDigest,
    declarationDigest: compiled.digest,
    entryId,
    endpoint,
    authentication: compiled.declaration.authentication,
    catalogRevision: input.catalogRevision ?? null,
    readSet: input.readSet ?? null,
    policyWrites: input.policyWrites ?? null,
    summary: `${entryId} -> ${endpoint}: ${writeCount} write Action(s), ${readCount} read Action(s).`,
    actions,
    versionHeadersToConfirm,
    currentSelection: input.currentSelection
      ? {
          versionDigest: input.currentSelection.versionDigest,
          bindingRevision: input.currentSelection.bindingRevision,
          endpoint: input.currentSelection.endpoint,
          accountId: input.currentSelection.accountId,
          audiences: input.currentSelection.audiences,
        }
      : null,
    diff,
    affectedRestrictions,
    selectionHeld,
    usableGrants: input.usableGrants ?? [],
    activationSteps: input.activationSteps ?? [
      { step: 'stage', status: 'pending' },
      {
        step: 'secret',
        status: compiled.declaration.authentication.kind === 'none' ? 'committed' : 'pending',
      },
      {
        step: 'grant',
        status: compiled.declaration.authentication.kind === 'none' ? 'committed' : 'pending',
      },
      { step: 'select', status: 'pending' },
    ],
    reviewChecks,
  };
}

/** Validates that a connector connection satisfies its declaration's connectionFields and auth. */
export function validateConnectorConnection(
  declaration: ConnectorDeclaration,
  connection: ConnectorConnection,
  options?: { readonly allowLoopbackForTest?: boolean | undefined }
): void {
  const url = new URL(connection.endpoint);
  if (!options?.allowLoopbackForTest && isNonPublicWorkerSandboxNetworkHost(url.hostname)) {
    invalid('Connector endpoint must target a public HTTPS host.', ['connection', 'endpoint']);
  }
  if (containsRecognizableSecret(connection.connectionValues)) {
    invalid('Connection values must not contain recognizable raw secret values.', [
      'connection',
      'connectionValues',
    ]);
  }
  const declaredFields = new Map((declaration.connectionFields ?? []).map((f) => [f.name, f]));
  for (const [key, value] of Object.entries(connection.connectionValues)) {
    const def = declaredFields.get(key);
    if (!def)
      invalid(`Undeclared connectionValue: ${key}`, ['connection', 'connectionValues', key]);
    if (value.length > def.maxLength) {
      invalid(`connectionValue ${key} exceeds maxLength ${def.maxLength}.`, [
        'connection',
        'connectionValues',
        key,
      ]);
    }
  }
  for (const fieldDef of declaredFields.values()) {
    if (fieldDef.required && !Object.hasOwn(connection.connectionValues, fieldDef.name)) {
      invalid(`Missing required connectionValue: ${fieldDef.name}`, [
        'connection',
        'connectionValues',
      ]);
    }
  }
  if (declaration.authentication.kind === 'none') {
    if (connection.grants.people?.secret || connection.grants.workers?.secret) {
      invalid('Authentication kind "none" must not attach Vault grants.', ['connection', 'grants']);
    }
  } else {
    if (connection.audiences.people && !connection.grants.people?.secret) {
      invalid('Enabled people audience requires a people Vault grant.', ['connection', 'grants']);
    }
    if (connection.audiences.workers && !connection.grants.workers?.secret) {
      invalid('Enabled workers audience requires a workers Vault grant.', ['connection', 'grants']);
    }
  }
}

export type ConnectorCallOutcome = 'denied' | 'failed' | 'unknown' | 'precondition_failed';

export class ConnectorCallError extends Error {
  public readonly outcome: ConnectorCallOutcome;
  public readonly traceId: string;
  public readonly stage: 'admission' | 'exchange' | 'response' | 'release';

  public constructor(
    traceId: string,
    stage: 'admission' | 'exchange' | 'response' | 'release',
    outcome: ConnectorCallOutcome,
    { cause }: ErrorOptions
  ) {
    super(`Connector call ${outcome === 'unknown' ? 'outcome unknown' : outcome} (${traceId}).`);
    this.name = 'ConnectorCallError';
    this.traceId = traceId;
    this.stage = stage;
    this.outcome = outcome;
    try {
      logRedactedErrorCause(`gateway.connector.${outcome}`, cause, {
        traceId,
        stage,
        outcome,
      });
    } catch {
      // Diagnostic sink failure never alters outcome.
    }
  }
}

function encodePathSegmentStrict(value: unknown): string {
  const raw = typeof value === 'string' ? value : String(value);
  if (
    raw.length === 0 ||
    raw === '.' ||
    raw === '..' ||
    raw.includes('/') ||
    raw.includes('\\') ||
    /[\p{C}]/u.test(raw) ||
    /%2f|%5c|%2e/i.test(raw)
  ) {
    invalid('Path parameter contains disallowed segment characters.');
  }
  return encodeURIComponent(raw);
}

function validateScalarInput(schema: StrictJsonSchema, value: unknown): string | number | boolean {
  if (!('type' in schema)) invalid('Expected scalar input schema.');
  if (schema.type === 'string') {
    if (
      typeof value !== 'string' ||
      exceedsMaxLength(value, schema.maxLength) ||
      (schema.enum && !schema.enum.includes(value))
    ) {
      invalid('Invalid string argument.');
    }
    return value;
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (schema.type === 'integer' && !Number.isSafeInteger(value)) ||
      value < schema.minimum ||
      value > schema.maximum
    ) {
      invalid('Invalid numeric argument.');
    }
    return value;
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') invalid('Invalid boolean argument.');
    return value;
  }
  invalid('Expected scalar input schema.');
}

function buildBodyFromSchema(
  schema: StrictJsonSchemaObject,
  callerObj: Record<string, unknown>,
  connectionValues: Readonly<Record<string, string>>,
  isRoot: boolean
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  // Refuse caller supplying any key that is const, connectionField, or undeclared (Answer §3).
  if (!isRoot) {
    for (const key of Object.keys(callerObj)) {
      if (!Object.hasOwn(schema.properties, key)) invalid(`Unknown body property: ${key}`);
    }
  }
  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (isConnectionFieldRef(propSchema)) {
      if (Object.hasOwn(callerObj, key)) {
        invalid(`Caller cannot override connectionField "${key}".`);
      }
      if (!Object.hasOwn(connectionValues, propSchema.connectionField)) {
        invalid(`Missing connectionValue for "${propSchema.connectionField}".`);
      }
      out[key] = connectionValues[propSchema.connectionField]!;
      continue;
    }
    if (isConstSchema(propSchema)) {
      if (Object.hasOwn(callerObj, key)) {
        invalid(`Caller cannot override constant "${key}".`);
      }
      out[key] = propSchema.const;
      continue;
    }
    const provided = Object.hasOwn(callerObj, key) && callerObj[key] !== undefined;
    if (!provided) {
      if (schema.required?.includes(key)) invalid(`Missing required body field: ${key}`);
      continue;
    }
    out[key] = validateRecursiveValue(propSchema, callerObj[key], connectionValues);
  }
  return out;
}

function validateRecursiveValue(
  schema: StrictJsonSchema,
  value: unknown,
  connectionValues: Readonly<Record<string, string>>
): unknown {
  if (isConstSchema(schema) || isConnectionFieldRef(schema)) {
    invalid('Unexpected caller value for fixed field.');
  }
  if ('type' in schema) {
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        invalid('Expected object value.');
      }
      return buildBodyFromSchema(schema, value as Record<string, unknown>, connectionValues, false);
    }
    if (schema.type === 'array') {
      if (!Array.isArray(value) || value.length > schema.maxItems) {
        invalid('Invalid array value or length.');
      }
      return value.map((item) => validateRecursiveValue(schema.items, item, connectionValues));
    }
    return validateScalarInput(schema, value);
  }
  invalid('Invalid schema.');
}

function projectOutputStrict(schema: StrictJsonSchema, value: unknown): unknown {
  if (isConstSchema(schema)) {
    if (value !== schema.const) invalid('Response constant mismatch.');
    return value;
  }
  if (isConnectionFieldRef(schema)) invalid('connectionField not valid in response schema.');
  if ('type' in schema) {
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        invalid('Response value is not an object.');
      }
      const source = value as Record<string, unknown>;
      const projected: Record<string, unknown> = Object.create(null);
      for (const reqKey of schema.required ?? []) {
        if (!Object.hasOwn(source, reqKey)) invalid(`Missing required response field: ${reqKey}`);
      }
      for (const [key, child] of Object.entries(schema.properties)) {
        if (Object.hasOwn(source, key) && source[key] !== undefined) {
          projected[key] = projectOutputStrict(child, source[key]);
        }
      }
      return Object.freeze(projected);
    }
    if (schema.type === 'array') {
      if (!Array.isArray(value) || value.length > schema.maxItems) {
        invalid('Response array exceeds bounds or is not an array.');
      }
      return Object.freeze(value.map((item) => projectOutputStrict(schema.items, item)));
    }
    return validateScalarInput(schema, value);
  }
  invalid('Invalid output schema.');
}

function rejectSecretEchoes(raw: string, decoded: string | null, secret: string | null): void {
  if (!secret) return;
  const material = Buffer.from(secret, 'utf8');
  const hex = material.toString('hex');
  const uri = encodeURIComponent(secret);
  const variants = new Set<string>([
    secret,
    uri,
    uri.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
    new URLSearchParams([['v', secret]]).toString().slice(2),
    material.toString('base64').replace(/=+$/, ''),
    material.toString('base64url'),
    hex,
    hex.toUpperCase(),
  ]);
  for (const variant of variants) {
    if (
      raw.includes(variant) ||
      (decoded !== null && decoded.includes(JSON.stringify(variant).slice(1, -1)))
    ) {
      invalid('Secret material echoed in upstream response.');
    }
  }
}

async function readBoundedBody(
  response: Response,
  expectedUrl: string,
  signal: AbortSignal
): Promise<string> {
  if (
    response.redirected ||
    (response.status >= 300 && response.status < 400) ||
    (response.url && response.url !== expectedUrl) ||
    Number(response.headers.get('content-length')) > WIRE_LIMIT_BYTES
  ) {
    void response.body?.cancel().catch(() => {});
    invalid('Redirected or oversized upstream response.');
  }
  signal.throwIfAborted();
  if (!response.body) return '';
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      // cancel() also resolves a pending read with done, not proof of a complete response.
      signal.throwIfAborted();
      if (done) break;
      total += value.length;
      if (total > WIRE_LIMIT_BYTES) invalid('Upstream response exceeded 512 KiB limit.');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export interface ConnectorSink {
  readonly secret: string | null;
  readonly signal: AbortSignal;
  readonly recheckAdmission: () => Promise<void> | void;
  readonly exchange: (request: Request) => Promise<Response>;
  readonly allowLoopbackForTest?: boolean | undefined;
  /**
   * When true, the caller runs the post-exchange disclosure recheck immediately AFTER durably
   * recording the completed in-flight call so withdrawal never discards the recorded receipt.
   */
  readonly deferReleaseCheck?: boolean | undefined;
}

export interface PreparedConnectorCall {
  readonly url: string;
  readonly method: string;
  readonly targets: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly dispatch: (sink: ConnectorSink) => Promise<{
    readonly traceId: string;
    readonly result: unknown;
    readonly incomplete?: true;
  }>;
}

/**
 * Binds and normalizes one HTTP-OpenAPI Action call before any secret is released.
 * Enforces caller-input isolation, single-segment path encoding, optional query omission,
 * conditional write enforcement, redirect refusal, encoded secret-echo refusal, pre-projection
 * success rules, and strict recursive output projection.
 */
export function prepareConnectorCall(pin: ConnectorAction, args: unknown): PreparedConnectorCall {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    invalid('Action arguments must be a JSON object.');
  }
  const callerArgs = args as Record<string, unknown>;
  const { action, connection, authentication } = pin;
  if (!connection.workspaceIds.includes(pin.workspaceId)) {
    invalid('Connector connection does not authorize this Workspace.');
  }
  const { openapi } = action;
  const connValues = connection.connectionValues;

  const allowedTopLevelInputs = new Set<string>();
  const resolvedValuesForTargets: Record<string, unknown> = Object.create(null);

  // Build path & query & headers
  let resolvedPath = openapi.path;
  const queryParams = new URLSearchParams();
  const headers: Record<string, string> = {};

  for (const param of openapi.parameters ?? []) {
    if (param.in === 'path') {
      let val: string | number | boolean;
      if (isConnectionFieldRef(param.schema)) {
        if (Object.hasOwn(callerArgs, param.name)) {
          invalid(`Caller cannot override connectionField parameter "${param.name}".`);
        }
        val = connValues[param.schema.connectionField]!;
        if (val === undefined) invalid(`Missing connectionValue: ${param.schema.connectionField}`);
        resolvedValuesForTargets[param.schema.connectionField] = val;
      } else if (isConstSchema(param.schema)) {
        if (Object.hasOwn(callerArgs, param.name)) {
          invalid(`Caller cannot override constant parameter "${param.name}".`);
        }
        val = param.schema.const;
      } else {
        allowedTopLevelInputs.add(param.name);
        if (!Object.hasOwn(callerArgs, param.name) || callerArgs[param.name] === undefined) {
          invalid(`Missing required path parameter: ${param.name}`);
        }
        val = validateScalarInput(param.schema, callerArgs[param.name]);
      }
      resolvedValuesForTargets[param.name] = val;
      resolvedPath = resolvedPath.replace(`{${param.name}}`, encodePathSegmentStrict(val));
    } else if (param.in === 'query') {
      if (isConnectionFieldRef(param.schema)) {
        if (Object.hasOwn(callerArgs, param.name)) {
          invalid(`Caller cannot override connectionField query parameter "${param.name}".`);
        }
        const val = connValues[param.schema.connectionField];
        if (val === undefined) invalid(`Missing connectionValue: ${param.schema.connectionField}`);
        queryParams.append(param.name, val);
        resolvedValuesForTargets[param.name] = val;
        resolvedValuesForTargets[param.schema.connectionField] = val;
      } else if (isConstSchema(param.schema)) {
        if (Object.hasOwn(callerArgs, param.name)) {
          invalid(`Caller cannot override constant query parameter "${param.name}".`);
        }
        queryParams.append(param.name, String(param.schema.const));
        resolvedValuesForTargets[param.name] = param.schema.const;
      } else {
        allowedTopLevelInputs.add(param.name);
        // Answer §9: missing optional query input is omitted, never sent as empty.
        if (!Object.hasOwn(callerArgs, param.name) || callerArgs[param.name] === undefined) {
          if (param.required === true) invalid(`Missing required query parameter: ${param.name}`);
          continue;
        }
        const val = validateScalarInput(param.schema, callerArgs[param.name]);
        queryParams.append(param.name, String(val));
        resolvedValuesForTargets[param.name] = val;
      }
    } else if (param.in === 'header') {
      if (isConnectionFieldRef(param.schema)) {
        const val = connValues[param.schema.connectionField];
        if (val === undefined) invalid(`Missing connectionValue: ${param.schema.connectionField}`);
        headers[param.name] = val;
        resolvedValuesForTargets[param.schema.connectionField] = val;
      } else if (isConstSchema(param.schema)) {
        headers[param.name] = String(param.schema.const);
      }
    }
  }

  if (openapi.conditionalWrite) {
    if (openapi.conditionalWrite.kind !== 'header')
      invalid('A body-field cannot enforce an outside precondition.');
    const { inputField, name } = openapi.conditionalWrite;
    allowedTopLevelInputs.add(inputField);
    const val = callerArgs[inputField];
    // HTTP ignores malformed dates. A wildcard If-Match proves existence, not the reviewed version.
    if (
      typeof val !== 'string' ||
      val.length > 256 ||
      (name === 'If-Unmodified-Since'
        ? !Number.isFinite(Date.parse(val)) || new Date(val).toUTCString() !== val
        : !(name === 'If-None-Match' && val === '*') && !/^"[!#-~]*"$/.test(val))
    )
      invalid(`Conditional write requires a valid ${name} value in ${inputField}.`);
    headers[name] = val;
  }

  let bodyBytes: Uint8Array | undefined;
  if (openapi.requestBody) {
    for (const [propName, propSchema] of Object.entries(openapi.requestBody.schema.properties)) {
      if (!isConstSchema(propSchema) && !isConnectionFieldRef(propSchema)) {
        allowedTopLevelInputs.add(propName);
      }
    }
    const builtBody = buildBodyFromSchema(openapi.requestBody.schema, callerArgs, connValues, true);
    for (const [k, v] of Object.entries(builtBody)) {
      resolvedValuesForTargets[k] = v;
    }
    if (openapi.requestBody.contentType === 'application/json') {
      headers['Content-Type'] = 'application/json';
      bodyBytes = Buffer.from(JSON.stringify(builtBody), 'utf8');
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(builtBody)) {
        form.append(k, String(v));
      }
      bodyBytes = Buffer.from(form.toString(), 'utf8');
    }
    if (bodyBytes.byteLength > WIRE_LIMIT_BYTES) {
      invalid('Request body exceeds 512 KiB limit.');
    }
  }

  // Refuse any undeclared or fixed caller arguments!
  for (const key of Object.keys(callerArgs)) {
    if (!allowedTopLevelInputs.has(key)) {
      invalid(`Unexpected or fixed caller argument: ${key}`);
    }
  }

  const targets = Object.fromEntries(
    action.targets.map((name) => [
      name,
      Object.hasOwn(resolvedValuesForTargets, name)
        ? resolvedValuesForTargets[name]
        : connValues[name],
    ])
  );

  const trimmedEndpoint = connection.endpoint.replace(/\/+$/, '');
  const queryText = queryParams.toString();
  const fullUrl = `${trimmedEndpoint}${resolvedPath}${queryText ? `?${queryText}` : ''}`;

  let consumed = false;
  return {
    url: fullUrl,
    method: openapi.method,
    targets: Object.freeze(targets),
    headers: Object.freeze(headers),
    body: bodyBytes ? Buffer.from(bodyBytes).toString('utf8') : null,
    async dispatch(sink: ConnectorSink) {
      if (consumed) throw new Error('Connector call already attempted.');
      consumed = true;
      const traceId = randomUUID();
      let stage: 'admission' | 'exchange' | 'response' | 'release' = 'admission';
      const signal = AbortSignal.any([sink.signal, AbortSignal.timeout(15_000)]);
      try {
        signal.throwIfAborted();
        const parsedTarget = new URL(fullUrl);
        if (
          !sink.allowLoopbackForTest &&
          isNonPublicWorkerSandboxNetworkHost(parsedTarget.hostname)
        ) {
          invalid('Destination host is not public.');
        }
        await sink.recheckAdmission();

        const requestHeaders: Record<string, string> = { ...headers };
        if (authentication.kind === 'header') {
          if (!sink.secret || /[\r\n]/.test(sink.secret)) {
            invalid('Missing or invalid credential material for header authentication.');
          }
          requestHeaders[authentication.headerName] =
            authentication.scheme === 'bearer' ? `Bearer ${sink.secret}` : sink.secret;
        }

        const request = new Request(fullUrl, {
          method: openapi.method,
          redirect: 'error',
          signal,
          headers: requestHeaders,
          ...(bodyBytes !== undefined ? { body: Buffer.from(bodyBytes) } : {}),
        });

        // Cancellation can arrive during the last admission wait.
        signal.throwIfAborted();
        stage = 'exchange';
        let response: Response;
        try {
          response = await new Promise<Response>((resolve, reject) => {
            const onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            sink.exchange(request).then(
              (res) => {
                signal.removeEventListener('abort', onAbort);
                resolve(res);
              },
              (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
              }
            );
          });
        } catch (cause) {
          throw new ConnectorCallError(traceId, 'exchange', 'unknown', { cause });
        }

        const raw = await readBoundedBody(response, request.url, signal);

        // Conditional write mismatch enforced by destination (Open rule 3).
        if (openapi.conditionalWrite && response.status === 412) {
          rejectSecretEchoes(raw, null, sink.secret);
          throw new ConnectorCallError(traceId, 'response', 'precondition_failed', {
            cause: new Error(`Destination returned status ${response.status}`),
          });
        }

        if (!openapi.response.successStatus.includes(response.status)) {
          rejectSecretEchoes(raw, null, sink.secret);
          throw new ConnectorCallError(
            traceId,
            'response',
            action.effect === 'write' ? 'unknown' : 'failed',
            {
              cause: new Error(`Unexpected status ${response.status}`),
            }
          );
        }

        if (openapi.response.emptyBody) {
          if (raw.trim().length > 0) {
            rejectSecretEchoes(raw, null, sink.secret);
            throw new ConnectorCallError(traceId, 'response', 'failed', {
              cause: new Error('Expected empty response body.'),
            });
          }
          if (!sink.deferReleaseCheck) {
            stage = 'release';
            await sink.recheckAdmission();
          }
          return { traceId, result: null };
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (cause) {
          rejectSecretEchoes(raw, null, sink.secret);
          throw new ConnectorCallError(
            traceId,
            'response',
            action.effect === 'write' ? 'unknown' : 'failed',
            { cause }
          );
        }
        rejectSecretEchoes(raw, JSON.stringify(parsed), sink.secret);

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ConnectorCallError(
            traceId,
            'response',
            action.effect === 'write' ? 'unknown' : 'failed',
            { cause: new Error('Response body is not a JSON object.') }
          );
        }

        // Answer §§3, 9: evaluate successRule on FULL response BEFORE stripping undeclared fields!
        let incomplete = false;
        if (openapi.response.successRule?.kind === 'absent-or-empty-array') {
          const ruleField = openapi.response.successRule.field;
          const record = parsed as Record<string, unknown>;
          if (Object.hasOwn(record, ruleField)) {
            const val = record[ruleField];
            if (!Array.isArray(val)) {
              // Answer §9: a field of another type than a list is never a success.
              throw new ConnectorCallError(
                traceId,
                'response',
                action.effect === 'write' ? 'unknown' : 'failed',
                { cause: new Error(`Success rule field "${ruleField}" is not an array.`) }
              );
            }
            if (val.length > 0) {
              // Answer §§5, 9, case 16: GraphQL write with data+errors -> unknown, never resend; read -> incomplete!
              if (action.effect === 'write') {
                throw new ConnectorCallError(traceId, 'response', 'unknown', {
                  cause: new Error(`Write response reported non-empty "${ruleField}".`),
                });
              }
              incomplete = true;
            }
          }
        }

        if (!sink.deferReleaseCheck) {
          stage = 'release';
          await sink.recheckAdmission();
        }
        const projected = projectOutputStrict(openapi.response.schema!, parsed);
        return incomplete
          ? { traceId, result: projected, incomplete: true }
          : { traceId, result: projected };
      } catch (cause) {
        if (cause instanceof ConnectorCallError) throw cause;
        const outcome: ConnectorCallOutcome =
          stage === 'admission' || stage === 'release'
            ? 'denied'
            : stage === 'exchange'
              ? 'unknown'
              : 'failed';
        throw new ConnectorCallError(traceId, stage, outcome, { cause });
      }
    },
  };
}
