import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ModelPresetsConfig, ModelPresetsConfigSchema } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import {
  getNodeValue,
  type Node as JsoncNode,
  type ParseError,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser';
import { z } from 'zod';
import { findConfigTemplateFile } from '../storage/fs-layout.js';
import { BootConfigError } from './mode.js';
import { type UnknownConfigKey, unknownConfigKeys } from './unknown-config-keys.js';

const ROOT_CONTROL_KEYS = new Set(['schemaVersion', 'requiredFeatures', 'tiers', 'extensions']);

/** One 1-based line and column computed from a UTF-16 offset in a JSONC source string. */
export interface JsoncLineColumn {
  readonly line: number;
  readonly column: number;
}

/** Converts a character offset in source text to 1-based line and column numbers. */
export function offsetToLineColumn(source: string, offset: number): JsoncLineColumn {
  let line = 1;
  let lineStart = 0;
  const bounded = Math.min(Math.max(0, offset), source.length);
  for (let i = 0; i < bounded; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: bounded - lineStart + 1 };
}

function formatChildPath(parent: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${parent}.${key}`
    : `${parent}[${JSON.stringify(key)}]`;
}

/** Formats one Zod issue path as a JSONPath, including the first unrecognized key when present. */
export function formatZodIssueJsonPath(issue: z.core.$ZodIssue): string {
  let path = '$';
  for (const segment of issue.path) {
    if (typeof segment === 'number') {
      path = `${path}[${segment}]`;
    } else {
      path = formatChildPath(path, String(segment));
    }
  }
  if (issue.code === 'unrecognized_keys' && issue.keys.length > 0) {
    return formatChildPath(path, issue.keys[0]!);
  }
  return path;
}

/** Returns the exact JSONPath of the first issue in a ZodError, or `$` when none has a path. */
export function formatFirstZodIssueJsonPath(error: z.ZodError): string {
  const first = error.issues[0];
  return first ? formatZodIssueJsonPath(first) : '$';
}

/**
 * Structured error thrown when `model-presets.jsonc` has malformed JSONC or duplicate control keys
 * detected before reducing the AST to a JavaScript object.
 */
export class ModelPresetsJsoncError extends BootConfigError {
  public readonly jsonPath: string | null;
  public readonly location: JsoncLineColumn | null;
  public readonly endLocation: JsoncLineColumn | null;

  public constructor(
    code: string,
    message: string,
    options?: {
      readonly jsonPath?: string | null;
      readonly location?: JsoncLineColumn | null;
      readonly endLocation?: JsoncLineColumn | null;
      readonly cause?: unknown;
    }
  ) {
    super(code, message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ModelPresetsJsoncError';
    this.jsonPath = options?.jsonPath ?? null;
    this.location = options?.location ?? null;
    this.endLocation = options?.endLocation ?? null;
  }
}

function checkDuplicateObjectKeys(
  node: JsoncNode,
  source: string,
  sourceName: string,
  parentPath: string,
  onlyKeys?: ReadonlySet<string>
): void {
  if (node.type !== 'object' || !node.children) return;
  const seen = new Set<string>();
  for (const property of node.children) {
    if (property.type !== 'property' || !property.children || property.children.length < 1) {
      continue;
    }
    const keyNode = property.children[0];
    if (!keyNode || typeof keyNode.value !== 'string') continue;
    const key = keyNode.value;
    if (onlyKeys && !onlyKeys.has(key)) continue;
    if (seen.has(key)) {
      const jsonPath = formatChildPath(parentPath, key);
      const location = offsetToLineColumn(source, keyNode.offset);
      const endLocation = offsetToLineColumn(source, keyNode.offset + Math.max(keyNode.length, 1));
      throw new ModelPresetsJsoncError(
        'duplicate_jsonc_key',
        `Duplicate key ${JSON.stringify(key)} in ${sourceName} at ${jsonPath} (line ${location.line}, column ${location.column}).`,
        { jsonPath, location, endLocation }
      );
    }
    seen.add(key);
  }
}

/**
 * Parses `model-presets.jsonc` via the JSONC AST (`parseTree`) and rejects duplicate decoded
 * control keys at root (`schemaVersion`, `requiredFeatures`, `tiers`, `extensions`), tier, and
 * entry levels before reducing the document to a plain object.
 */
export function parseModelPresetsJsonc(
  source: string,
  sourceName = 'DATA_ROOT/config/model-presets.jsonc'
): Record<string, unknown> {
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });

  if (errors.length > 0) {
    const first = errors[0]!;
    const location = offsetToLineColumn(source, first.offset);
    const endLocation = offsetToLineColumn(source, first.offset + Math.max(first.length, 1));
    const details = errors
      .map((error) => {
        const pos = offsetToLineColumn(source, error.offset);
        return `${printParseErrorCode(error.error)} at line ${pos.line}, column ${pos.column}`;
      })
      .join(', ');
    throw new ModelPresetsJsoncError(
      'invalid_jsonc',
      `Invalid JSONC in ${sourceName} at $: ${details}.`,
      { jsonPath: '$', location, endLocation }
    );
  }

  if (!root || root.type !== 'object') {
    const startOffset = root ? root.offset : source.length;
    const length = root ? Math.max(root.length, 1) : 0;
    const location = offsetToLineColumn(source, startOffset);
    const endLocation = offsetToLineColumn(source, startOffset + length);
    throw new ModelPresetsJsoncError(
      'invalid_jsonc_object',
      `Invalid JSONC in ${sourceName} at $ (line ${location.line}, column ${location.column}): expected an object.`,
      { jsonPath: '$', location, endLocation }
    );
  }

  checkDuplicateObjectKeys(root, source, sourceName, '$', ROOT_CONTROL_KEYS);

  const tiersProperty = root.children?.find(
    (child) =>
      child.type === 'property' && child.children?.[0]?.value === 'tiers' && child.children[1]
  );
  const tiersNode = tiersProperty?.children?.[1];
  if (tiersNode?.type === 'object') {
    checkDuplicateObjectKeys(tiersNode, source, sourceName, '$.tiers');
    for (const tierProp of tiersNode.children ?? []) {
      if (tierProp.type !== 'property' || !tierProp.children || tierProp.children.length < 2) {
        continue;
      }
      const tierKey = tierProp.children[0]?.value;
      const tierValue = tierProp.children[1];
      if (typeof tierKey !== 'string' || tierValue?.type !== 'array') continue;
      const tierPath = formatChildPath('$.tiers', tierKey);
      for (const [index, entryNode] of (tierValue.children ?? []).entries()) {
        if (entryNode.type === 'object') {
          checkDuplicateObjectKeys(entryNode, source, sourceName, `${tierPath}[${index}]`);
        }
      }
    }
  }

  const value = getNodeValue(root) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const location = offsetToLineColumn(source, root.offset);
    const endLocation = offsetToLineColumn(source, root.offset + Math.max(root.length, 1));
    throw new ModelPresetsJsoncError(
      'invalid_jsonc_object',
      `Invalid JSONC in ${sourceName} at $ (line ${location.line}, column ${location.column}): expected an object.`,
      { jsonPath: '$', location, endLocation }
    );
  }
  return value as Record<string, unknown>;
}

/** Returns the canonical `model-presets.jsonc` path under one Data Root. */
export function modelPresetsConfigPath(dataRoot = 'data'): string {
  return join(dataRoot, 'config', 'model-presets.jsonc');
}

/**
 * Parses and validates `model-presets.jsonc` from pre-read text without touching the filesystem.
 * Returns `null` when the file is absent; fails closed on malformed JSONC, duplicate control keys,
 * unsupported retained format, or schema violations.
 */
export function parseModelPresetsFromText(
  content: string | null,
  sourcePath: string,
  reportUnknownKey?: (key: UnknownConfigKey, path: string) => void
): ModelPresetsConfig | null {
  if (content === null) return null;
  const canonicalSource = sourcePath.startsWith('DATA_ROOT/')
    ? sourcePath
    : 'DATA_ROOT/config/model-presets.jsonc';
  const raw = parseModelPresetsJsonc(content, canonicalSource);
  let parsed: ReturnType<typeof ModelPresetsConfigSchema.safeParse>;
  try {
    parsed = readRetainedV1(raw, (record) => ModelPresetsConfigSchema.safeParse(record));
  } catch (cause) {
    throw new ModelPresetsJsoncError(
      'invalid_model_presets_config',
      `Invalid model presets ${canonicalSource} at $.schemaVersion: Unsupported retained record format.`,
      { jsonPath: '$.schemaVersion', cause }
    );
  }
  if (!parsed.success) {
    const jsonPath = formatFirstZodIssueJsonPath(parsed.error);
    throw new ModelPresetsJsoncError(
      'invalid_model_presets_config',
      `Invalid model presets ${canonicalSource} at ${jsonPath}: ${z.prettifyError(parsed.error)}`,
      { jsonPath }
    );
  }
  for (const key of unknownConfigKeys('model-preset', raw, parsed.data)) {
    reportUnknownKey?.(key, sourcePath);
  }
  return parsed.data;
}

/** Finds the committed `data-templates/config/model-presets.jsonc` file from source or build paths. */
export function findSuppliedModelPresetsTemplatePath(): string | null {
  return findConfigTemplateFile('model-presets.jsonc');
}

/** Reads the supplied `model-presets.jsonc` data file without embedding any model names in code. */
export function readSuppliedModelPresetsTemplate(): string {
  const templatePath = findSuppliedModelPresetsTemplatePath();
  if (!templatePath) {
    throw new Error('Missing supplied configuration template for model-presets.jsonc.');
  }
  return readFileSync(templatePath, 'utf8');
}
