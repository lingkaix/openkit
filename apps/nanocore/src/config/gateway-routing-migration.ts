import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  GATEWAY_ROUTING_FEATURE,
  GatewayConfigLegacySchema,
  GatewayConfigSchema,
} from '@openkit/config-schema';
import { ensureCanonicalDirectory, readCanonicalTextFile } from '@openkit/storage';
import { applyEdits, findNodeAtLocation, modify, parseTree } from 'jsonc-parser';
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

    const {
      text: migratedText,
      removedPaths,
      manualEdits,
    } = rewriteLegacyGatewayJsonc(currentText, currentRaw);

    const validatedRaw = parseJsoncObject(migratedText, gatewayPath);
    const validated = GatewayConfigSchema.safeParse(validatedRaw);
    if (!validated.success) {
      throw new Error(
        `Migrated gateway.jsonc failed gateway.routing.v1 validation: ${z.prettifyError(validated.error)}`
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
        'config/gateway.jsonc changed during startup migration; original file was preserved.'
      );
    }

    try {
      writeFileAtomic(gatewayPath, migratedText, Number(beforeStat.mode & 0o777n));
    } catch (cause) {
      const steps = manualEdits.map((step, index) => `${index + 1}. ${step}`).join(' ');
      throw new Error(
        `Cannot write migrated config/gateway.jsonc. Apply these exact edits manually and restart NanoCore: ${steps}`,
        { cause }
      );
    }

    return { lock, migrated: true, removedPaths };
  } catch (error) {
    lock.release();
    throw error;
  }
}

/** Applies AST-preserving JSONC edits to upgrade one validated legacy gateway.jsonc document. */
function rewriteLegacyGatewayJsonc(
  originalText: string,
  raw: Record<string, unknown>
): {
  readonly text: string;
  readonly removedPaths: readonly string[];
  readonly manualEdits: readonly string[];
} {
  let text = originalText;
  const removedPaths: string[] = [];
  const manualEdits: string[] = [];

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

  const removePropertyPreservingComments = (path: Array<string | number>): boolean => {
    const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
    const valueNode = tree ? findNodeAtLocation(tree, path) : undefined;
    const propNode = valueNode?.parent;
    const objNode = propNode?.parent;
    if (!propNode || propNode.type !== 'property' || !objNode || objNode.type !== 'object') {
      return false;
    }
    const propEnd = propNode.offset + propNode.length;
    let cursor = propEnd;
    while (cursor < text.length && /[ \t\r\n]/.test(text[cursor]!)) cursor += 1;
    if (text[cursor] === ',') {
      text = applyEdits(text, [
        { offset: propNode.offset, length: cursor + 1 - propNode.offset, content: '' },
      ]);
      return true;
    }
    const children = objNode.children ?? [];
    const propIndex = children.indexOf(propNode);
    if (propIndex > 0) {
      const prev = children[propIndex - 1]!;
      let prevCursor = prev.offset + prev.length;
      while (prevCursor < propNode.offset && text[prevCursor] !== ',') prevCursor += 1;
      if (prevCursor < propNode.offset && text[prevCursor] === ',') {
        text = applyEdits(text, [
          { offset: prevCursor, length: 1, content: '' },
          { offset: propNode.offset, length: propNode.length, content: '' },
        ]);
        return true;
      }
    }
    text = applyEdits(text, [{ offset: propNode.offset, length: propNode.length, content: '' }]);
    return true;
  };

  const hasNode = (path: Array<string | number>): boolean => {
    const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
    return tree ? findNodeAtLocation(tree, path) !== undefined : false;
  };

  const existingFeatures = Array.isArray(raw.requiredFeatures)
    ? raw.requiredFeatures.filter((item): item is string => typeof item === 'string')
    : [];
  manualEdits.push(`add "${GATEWAY_ROUTING_FEATURE}" to $.requiredFeatures`);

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
      if (hasNode(['logicalModels', i, 'routing', 'strategy'])) {
        removedPaths.push(`$.logicalModels[${i}].routing.strategy`);
        replaceValueInPlace(['logicalModels', i, 'routing', 'strategy'], targetStrategy);
        manualEdits.push(
          `replace conflicting $.logicalModels[${i}].routing.strategy with "${targetStrategy}"`
        );
      } else {
        edit(['logicalModels', i, 'routing', 'strategy'], targetStrategy);
        manualEdits.push(`set $.logicalModels[${i}].routing.strategy to "${targetStrategy}"`);
      }
      if (hasNode(['logicalModels', i, 'routing', 'pick'])) {
        removedPaths.push(`$.logicalModels[${i}].routing.pick`);
        removePropertyPreservingComments(['logicalModels', i, 'routing', 'pick']);
        manualEdits.push(`remove conflicting $.logicalModels[${i}].routing.pick`);
      }
      if (hasNode(['logicalModels', i, 'routing', 'autoFailover'])) {
        removePropertyPreservingComments(['logicalModels', i, 'routing', 'autoFailover']);
        manualEdits.push(`remove $.logicalModels[${i}].routing.autoFailover`);
      }
    } else {
      edit(['logicalModels', i, 'routing'], { strategy: targetStrategy });
      manualEdits.push(`set $.logicalModels[${i}].routing to {"strategy":"${targetStrategy}"}`);
    }

    const routes = Array.isArray(modelRecord.routes) ? modelRecord.routes : [];
    for (let j = 0; j < routes.length; j += 1) {
      if (hasNode(['logicalModels', i, 'routes', j, 'logicalModelId'])) {
        removedPaths.push(`$.logicalModels[${i}].routes[${j}].logicalModelId`);
        removePropertyPreservingComments(['logicalModels', i, 'routes', j, 'logicalModelId']);
        manualEdits.push(`remove conflicting $.logicalModels[${i}].routes[${j}].logicalModelId`);
      }
    }
  }

  const nextFeatures = [...existingFeatures, GATEWAY_ROUTING_FEATURE];
  edit(['requiredFeatures'], nextFeatures);

  return { text, removedPaths, manualEdits };
}
