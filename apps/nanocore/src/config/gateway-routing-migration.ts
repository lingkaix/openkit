import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  GATEWAY_ROUTING_FEATURE,
  GatewayConfigLegacySchema,
  GatewayConfigSchema,
} from '@openkit/config-schema';
import { ensureCanonicalDirectory, readCanonicalTextFile } from '@openkit/storage';
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  parseTree,
  type SyntaxKind,
} from 'jsonc-parser';

// Local mirrors for jsonc-parser's ambient const enum under verbatimModuleSyntax.
const JSONC_COMMA_TOKEN: SyntaxKind.CommaToken = 5;
const JSONC_LINE_COMMENT: SyntaxKind.LineCommentTrivia = 12;
const JSONC_BLOCK_COMMENT: SyntaxKind.BlockCommentTrivia = 13;
const JSONC_EOF: SyntaxKind.EOF = 17;

import { z } from 'zod';
import { acquireDataRootLock, type DataRootLock, dataRootLockPath } from '../bootstrap/lock.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import { parseJsoncObject } from './jsonc.js';

/** Result of the startup check and optional one-way migration for config/gateway.jsonc. */
export interface GatewayStartupPreparationResult {
  /** Retained instance lock when migration had to acquire it early; caller reuses until exit. */
  readonly lock: DataRootLock | null;
  /** True when gateway.jsonc was migrated during this startup. */
  readonly migrated: boolean;
  /** JSONPaths of conflicting legacy-ignored keys removed during migration. */
  readonly removedPaths: readonly string[];
}

const JSONC_FORMAT_OPTIONS = {
  formattingOptions: { insertSpaces: true, tabSize: 2 },
};

/**
 * Checks whether a parsed gateway.jsonc document already declares gateway.routing.v1.
 */
function hasGatewayRoutingFeature(raw: Record<string, unknown>): boolean {
  return (
    Array.isArray(raw.requiredFeatures) && raw.requiredFeatures.includes(GATEWAY_ROUTING_FEATURE)
  );
}

/**
 * Checks whether a parsed gateway.jsonc object is a valid pre-gateway.routing.v1 document.
 */
export function isLegacyUnmigratedGatewayConfig(raw: Record<string, unknown>): boolean {
  return !hasGatewayRoutingFeature(raw) && GatewayConfigLegacySchema.safeParse(raw).success;
}

/** Formats every change-over failure with the file name, unchanged guarantee, and exact manual steps. */
function formatMigrationFailureMessage(reason: string, manualEdits: readonly string[]): string {
  const steps = manualEdits.map((step, index) => `${index + 1}. ${step}`).join(' ');
  return `${reason} The original config/gateway.jsonc was not changed. Apply these exact edits manually and restart NanoCore: ${steps}`;
}

/** Computes the exact manual migration steps from one validated legacy gateway.jsonc object. */
function describeLegacyGatewayManualEdits(raw: Record<string, unknown>): readonly string[] {
  const manualEdits: string[] = [`add "${GATEWAY_ROUTING_FEATURE}" to $.requiredFeatures`];
  const models = Array.isArray(raw.logicalModels) ? raw.logicalModels : [];
  for (let i = 0; i < models.length; i += 1) {
    const modelRecord =
      models[i] && typeof models[i] === 'object' && !Array.isArray(models[i])
        ? (models[i] as Record<string, unknown>)
        : {};
    const routingRecord =
      modelRecord.routing &&
      typeof modelRecord.routing === 'object' &&
      !Array.isArray(modelRecord.routing)
        ? (modelRecord.routing as Record<string, unknown>)
        : undefined;
    const targetStrategy = routingRecord?.autoFailover === false ? 'manual' : 'order';

    if (routingRecord) {
      if (Object.hasOwn(routingRecord, 'strategy')) {
        manualEdits.push(
          `replace conflicting $.logicalModels[${i}].routing.strategy with "${targetStrategy}"`
        );
      } else {
        manualEdits.push(`set $.logicalModels[${i}].routing.strategy to "${targetStrategy}"`);
      }
      if (Object.hasOwn(routingRecord, 'pick')) {
        manualEdits.push(`remove conflicting $.logicalModels[${i}].routing.pick`);
      }
      if (Object.hasOwn(routingRecord, 'autoFailover')) {
        manualEdits.push(`remove $.logicalModels[${i}].routing.autoFailover`);
      }
    } else {
      manualEdits.push(`set $.logicalModels[${i}].routing to {"strategy":"${targetStrategy}"}`);
    }

    const routes = Array.isArray(modelRecord.routes) ? modelRecord.routes : [];
    for (let j = 0; j < routes.length; j += 1) {
      const routeRecord =
        routes[j] && typeof routes[j] === 'object' && !Array.isArray(routes[j])
          ? (routes[j] as Record<string, unknown>)
          : undefined;
      if (routeRecord && Object.hasOwn(routeRecord, 'logicalModelId')) {
        manualEdits.push(`remove conflicting $.logicalModels[${i}].routes[${j}].logicalModelId`);
      }
    }
  }
  return manualEdits;
}

/**
 * Performs the accepted one-way startup migration for pre-gateway.routing.v1 config/gateway.jsonc
 * files before the first runtime configuration read.
 *
 * Read-only when the file is absent or already marked with gateway.routing.v1.
 * When migration is needed, acquires and returns the single instance DataRootLock so competing
 * starts serialize and the winning holder retains ownership until shutdown.
 */
export function prepareGatewayConfigForStartup(
  dataRoot: string,
  options: { readonly bootId: string }
): GatewayStartupPreparationResult {
  const gatewayPath = join(dataRoot, 'config', 'gateway.jsonc');
  if (!existsSync(gatewayPath)) {
    return { lock: null, migrated: false, removedPaths: [] };
  }

  const precheckText = readCanonicalTextFile(gatewayPath);
  const precheckRaw = parseJsoncObject(precheckText, gatewayPath);
  if (hasGatewayRoutingFeature(precheckRaw)) {
    return { lock: null, migrated: false, removedPaths: [] };
  }

  const precheckLegacy = GatewayConfigLegacySchema.safeParse(precheckRaw);
  if (!precheckLegacy.success) {
    // Format condition 5: files already refused by the legacy reader fail with the same error.
    throw new Error(
      `Invalid runtime config ${gatewayPath}: ${z.prettifyError(precheckLegacy.error)}`
    );
  }

  // Acquire the instance lock early so concurrent startups serialize on one migrator.
  ensureCanonicalDirectory(dirname(dataRootLockPath(dataRoot)), 0o777, 'retry-creation');
  const lock = acquireDataRootLock(dataRoot, { bootId: options.bootId });

  try {
    const beforeStat = statSync(gatewayPath, { bigint: true });
    const currentText = readCanonicalTextFile(gatewayPath);
    const currentRaw = parseJsoncObject(currentText, gatewayPath);
    if (hasGatewayRoutingFeature(currentRaw)) {
      return { lock, migrated: false, removedPaths: [] };
    }

    const legacyResult = GatewayConfigLegacySchema.safeParse(currentRaw);
    if (!legacyResult.success) {
      throw new Error(
        `Invalid runtime config ${gatewayPath}: ${z.prettifyError(legacyResult.error)}`
      );
    }

    const manualEdits = describeLegacyGatewayManualEdits(currentRaw);
    let migratedText: string;
    let removedPaths: readonly string[];
    let validatedRaw: Record<string, unknown>;
    try {
      const rewritten = rewriteLegacyGatewayJsonc(currentText, currentRaw);
      migratedText = rewritten.text;
      removedPaths = rewritten.removedPaths;
      validatedRaw = parseJsoncObject(migratedText, 'config/gateway.jsonc');
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        formatMigrationFailureMessage(
          `Startup migration could not rewrite config/gateway.jsonc cleanly: ${detail}`,
          manualEdits
        ),
        { cause }
      );
    }

    const validated = GatewayConfigSchema.safeParse(validatedRaw);
    if (!validated.success) {
      throw new Error(
        formatMigrationFailureMessage(
          `Migrated config/gateway.jsonc failed ${GATEWAY_ROUTING_FEATURE} validation: ${z.prettifyError(validated.error)}`,
          manualEdits
        ),
        { cause: validated.error }
      );
    }

    const afterStat = statSync(gatewayPath, { bigint: true });
    if (
      afterStat.dev !== beforeStat.dev ||
      afterStat.ino !== beforeStat.ino ||
      afterStat.size !== beforeStat.size ||
      afterStat.mtimeNs !== beforeStat.mtimeNs
    ) {
      throw new Error(
        formatMigrationFailureMessage(
          'config/gateway.jsonc changed during startup migration.',
          manualEdits
        )
      );
    }

    try {
      writeFileAtomic(gatewayPath, migratedText, Number(beforeStat.mode & 0o777n));
    } catch (cause) {
      throw new Error(
        formatMigrationFailureMessage('Cannot write migrated config/gateway.jsonc.', manualEdits),
        { cause }
      );
    }

    return { lock, migrated: true, removedPaths };
  } catch (error) {
    lock.release();
    throw error;
  }
}

/** Collects comments located inside one removed property slice so no comment is ever dropped. */
function preservedCommentsInSlice(slice: string): string {
  const scanner = createScanner(slice, false);
  const kept: string[] = [];
  while (scanner.scan() !== JSONC_EOF) {
    const token = scanner.getToken();
    if (token === JSONC_BLOCK_COMMENT) {
      kept.push(scanner.getTokenValue());
    } else if (token === JSONC_LINE_COMMENT) {
      kept.push(`${scanner.getTokenValue()}\n`);
    }
  }
  return kept.join(' ');
}

/** Applies AST-preserving JSONC edits to upgrade one validated legacy gateway.jsonc document. */
function rewriteLegacyGatewayJsonc(
  originalText: string,
  raw: Record<string, unknown>
): {
  readonly text: string;
  readonly removedPaths: readonly string[];
} {
  let text = originalText;
  const removedPaths: string[] = [];

  const edit = (path: Array<string | number>, value: unknown): void => {
    const edits = modify(text, path, value, JSONC_FORMAT_OPTIONS);
    text = applyEdits(text, edits);
  };

  const replaceValueInPlace = (path: Array<string | number>, value: unknown): boolean => {
    const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
    const node = tree ? findNodeAtLocation(tree, path) : undefined;
    if (!node) return false;
    text = applyEdits(text, [
      { offset: node.offset, length: node.length, content: JSON.stringify(value) },
    ]);
    return true;
  };

  const replacePropertyKeyAndValueInPlace = (
    path: Array<string | number>,
    nextKey: string,
    nextValue: unknown
  ): boolean => {
    const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
    const valueNode = tree ? findNodeAtLocation(tree, path) : undefined;
    const propNode = valueNode?.parent;
    const keyNode = propNode?.children?.[0];
    if (!propNode || propNode.type !== 'property' || !keyNode || !valueNode) return false;
    text = applyEdits(text, [
      { offset: keyNode.offset, length: keyNode.length, content: JSON.stringify(nextKey) },
      { offset: valueNode.offset, length: valueNode.length, content: JSON.stringify(nextValue) },
    ]);
    return true;
  };

  const removePropertyPreservingComments = (path: Array<string | number>): boolean => {
    const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
    const valueNode = tree ? findNodeAtLocation(tree, path) : undefined;
    const propNode = valueNode?.parent;
    const objNode = propNode?.parent;
    if (!propNode || propNode.type !== 'property' || !objNode || objNode.type !== 'object') {
      return false;
    }
    const replacement = preservedCommentsInSlice(
      text.slice(propNode.offset, propNode.offset + propNode.length)
    );
    const propEnd = propNode.offset + propNode.length;
    const afterScanner = createScanner(text, true);
    afterScanner.setPosition(propEnd);
    if (afterScanner.scan() === JSONC_COMMA_TOKEN) {
      const commaOffset = afterScanner.getTokenOffset();
      text = applyEdits(text, [
        { offset: propNode.offset, length: propNode.length, content: replacement },
        { offset: commaOffset, length: 1, content: '' },
      ]);
      return true;
    }
    const children = objNode.children ?? [];
    const propIndex = children.indexOf(propNode);
    if (propIndex > 0) {
      const prev = children[propIndex - 1]!;
      const prevScanner = createScanner(text, true);
      prevScanner.setPosition(prev.offset + prev.length);
      if (
        prevScanner.scan() === JSONC_COMMA_TOKEN &&
        prevScanner.getTokenOffset() < propNode.offset
      ) {
        const commaOffset = prevScanner.getTokenOffset();
        text = applyEdits(text, [
          { offset: commaOffset, length: 1, content: '' },
          { offset: propNode.offset, length: propNode.length, content: replacement },
        ]);
        return true;
      }
    }
    text = applyEdits(text, [
      { offset: propNode.offset, length: propNode.length, content: replacement },
    ]);
    return true;
  };

  const hasNode = (path: Array<string | number>): boolean => {
    const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
    return tree ? findNodeAtLocation(tree, path) !== undefined : false;
  };

  const existingFeatures = Array.isArray(raw.requiredFeatures)
    ? raw.requiredFeatures.filter((item): item is string => typeof item === 'string')
    : [];

  const models = Array.isArray(raw.logicalModels) ? raw.logicalModels : [];
  for (let i = 0; i < models.length; i += 1) {
    const modelRecord =
      models[i] && typeof models[i] === 'object' && !Array.isArray(models[i])
        ? (models[i] as Record<string, unknown>)
        : {};
    const routingRecord =
      modelRecord.routing &&
      typeof modelRecord.routing === 'object' &&
      !Array.isArray(modelRecord.routing)
        ? (modelRecord.routing as Record<string, unknown>)
        : undefined;
    const targetStrategy = routingRecord?.autoFailover === false ? 'manual' : 'order';

    if (hasNode(['logicalModels', i, 'routing'])) {
      const hasConflictingStrategy = hasNode(['logicalModels', i, 'routing', 'strategy']);
      const hasAutoFailover = hasNode(['logicalModels', i, 'routing', 'autoFailover']);
      if (hasConflictingStrategy) {
        removedPaths.push(`$.logicalModels[${i}].routing.strategy`);
        replaceValueInPlace(['logicalModels', i, 'routing', 'strategy'], targetStrategy);
        if (hasAutoFailover) {
          removePropertyPreservingComments(['logicalModels', i, 'routing', 'autoFailover']);
        }
      } else if (hasAutoFailover) {
        // Rename autoFailover -> strategy in place so surrounding comments and commas stay untouched.
        replacePropertyKeyAndValueInPlace(
          ['logicalModels', i, 'routing', 'autoFailover'],
          'strategy',
          targetStrategy
        );
      } else {
        edit(['logicalModels', i, 'routing', 'strategy'], targetStrategy);
      }
      if (hasNode(['logicalModels', i, 'routing', 'pick'])) {
        removedPaths.push(`$.logicalModels[${i}].routing.pick`);
        removePropertyPreservingComments(['logicalModels', i, 'routing', 'pick']);
      }
    } else {
      edit(['logicalModels', i, 'routing'], { strategy: targetStrategy });
    }

    const routes = Array.isArray(modelRecord.routes) ? modelRecord.routes : [];
    for (let j = 0; j < routes.length; j += 1) {
      if (hasNode(['logicalModels', i, 'routes', j, 'logicalModelId'])) {
        removedPaths.push(`$.logicalModels[${i}].routes[${j}].logicalModelId`);
        removePropertyPreservingComments(['logicalModels', i, 'routes', j, 'logicalModelId']);
      }
    }
  }

  const nextFeatures = [...existingFeatures, GATEWAY_ROUTING_FEATURE];
  edit(['requiredFeatures'], nextFeatures);

  return { text, removedPaths };
}
