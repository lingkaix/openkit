import { constants as fsConstants } from 'node:fs';
import { open as openFile, stat as statPath } from 'node:fs/promises';
import { ConfigApplyRequestSchema, selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import { createRequestId } from '@openkit/core-client';
import { RequestIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const ConfigReadSetSchema = ConfigApplyRequestSchema.shape.expectedReadSet;

/** Fixed upstream models.dev catalog URL; CLI never sends Core credentials or auth headers here. */
export const MODELS_DEV_CATALOG_URL = 'https://models.dev/api.json';
/** Bounded single-attempt timeout for upstream models.dev fetch (D8/§11.1). */
export const CATALOG_FETCH_TIMEOUT_MS = 30_000;
/** Hard decoded UTF-8 byte ceiling for both remote fetch and local file catalog inputs. */
export const CATALOG_MAX_DECODED_BYTES = 64 * 1024 * 1024;

const CatalogSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('models.dev') }).strict(),
  z.object({ kind: z.literal('file'), path: z.string().min(1) }).strict(),
]);

const CatalogTargetSchema = z.union([
  z.literal('catalog'),
  z.object({ providerId: z.string().min(1), addModels: z.boolean().optional() }).strict(),
]);

const CatalogSelectSchema = z
  .object({
    providers: z.record(
      z.string().min(1),
      z.union([z.literal('*'), z.array(z.string().min(1)).min(1)])
    ),
  })
  .strict();

const CatalogTargetKeySchema = z
  .object({
    scopeKind: z.literal('server'),
    ownerId: z.literal('server'),
    kind: z.union([z.literal('model-catalog'), z.literal('provider')]),
    instanceId: z.string().min(1),
  })
  .strict();

const FrozenExpectedApplySchema = z
  .object({
    key: CatalogTargetKeySchema,
    text: z.string().min(1),
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
    reason: z.string().min(1),
  })
  .strict();

const PreviewInputSchema = z
  .object({
    mode: z.literal('preview'),
    source: CatalogSourceSchema,
    select: CatalogSelectSchema.optional(),
    target: CatalogTargetSchema.optional(),
    reason: z.string().min(1).optional(),
  })
  .strict();

const ApplyInputSchema = z
  .object({
    mode: z.literal('apply'),
    expected: FrozenExpectedApplySchema,
  })
  .strict();

const ModelsCatalogInputSchema = z.discriminatedUnion('mode', [
  PreviewInputSchema,
  ApplyInputSchema,
]);

const VALID_MODALITIES = new Set(['text', 'image', 'audio', 'video', 'pdf']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Parses one JSON or JSONC (line/block comments and trailing commas) object without UMD parser deps. */
function parseJsoncObject(text) {
  let stripped = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      stripped += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 1;
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      if (i >= text.length) return null;
      i += 1;
      continue;
    }
    stripped += ch;
  }
  let normalized = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      normalized += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      normalized += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < stripped.length && /\s/u.test(stripped[j])) j += 1;
      if (stripped[j] === '}' || stripped[j] === ']') continue;
    }
    normalized += ch;
  }
  try {
    const parsed = JSON.parse(normalized);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Executes `openkit models catalog --input -` in preview or frozen-apply mode against public Core Config operations.
 *
 * @param {{
 *   rawInput: unknown,
 *   client: { operations: Record<string, (input: unknown) => Promise<any>> },
 *   state: { requestId?: string, sentRequestId?: string },
 *   fail: (code: string, message: string, exitCode: number, details?: unknown) => never,
 *   fetchImpl?: typeof globalThis.fetch,
 *   maxDecodedBytes?: number,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runModelsCatalogCommand({
  rawInput,
  client,
  state,
  fail,
  fetchImpl = globalThis.fetch,
  maxDecodedBytes = CATALOG_MAX_DECODED_BYTES,
  timeoutMs = CATALOG_FETCH_TIMEOUT_MS,
}) {
  const parsed = ModelsCatalogInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    fail(
      'invalid_input',
      `Invalid models catalog input: ${parsed.error.issues[0]?.message ?? 'invalid payload'}.`,
      2,
      { issues: parsed.error.issues }
    );
  }
  const input = parsed.data;
  if (input.mode === 'apply') {
    const { expected } = input;
    state.requestId = expected.requestId;
    state.sentRequestId = expected.requestId;
    const applied = await client.operations['config.apply']({
      key: expected.key,
      text: expected.text,
      expectedReadSet: expected.expectedReadSet,
      remove: false,
      requestId: expected.requestId,
      reason: expected.reason,
    });
    return {
      mode: 'apply',
      key: expected.key,
      requestId: expected.requestId,
      applied,
    };
  }

  const catalogData = await loadCatalogSource(input.source, {
    fail,
    fetchImpl,
    maxDecodedBytes,
    timeoutMs,
  });
  const { selectedProviders, skippedEmptyProviders } = selectAndProjectModels(
    catalogData,
    input.select,
    fail
  );

  const target = input.target ?? 'catalog';
  const targetKey =
    target === 'catalog'
      ? { scopeKind: 'server', ownerId: 'server', kind: 'model-catalog', instanceId: 'default' }
      : { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: target.providerId };

  const currentRead = await client.operations['config.read']({ key: targetKey });
  let baseDocument;
  if (currentRead.currentRevisionId !== null) {
    // D11: export the exact reviewed revision text rather than assuming config.read's shape.
    const exported = await client.operations['config.export']({
      key: targetKey,
      revisionId: currentRead.currentRevisionId,
    });
    if (exported.revisionId !== currentRead.currentRevisionId) {
      fail(
        'config_concurrent_change',
        'Exported revision did not match the reviewed head; run preview again.',
        1
      );
    }
    const parsedExport = parseJsoncObject(exported.text);
    if (!parsedExport) {
      fail(
        'config_export_invalid',
        'Exported standing configuration text could not be parsed as a JSON/JSONC object.',
        1
      );
    }
    baseDocument = parsedExport;
  } else if (target === 'catalog') {
    baseDocument = { schemaVersion: 1, providers: {} };
  } else {
    fail(
      'provider_not_found',
      `Provider "${target.providerId}" does not exist; create its endpoint and credentials before importing model facts.`,
      1
    );
  }

  const { nextDocument, diff, changedByProvider } =
    target === 'catalog'
      ? mergeCatalogDocument(baseDocument, selectedProviders)
      : mergeProviderDocument(baseDocument, selectedProviders, target, fail);

  const text = `${JSON.stringify(nextDocument, null, 2)}\n`;
  const validated = await client.operations['config.validate']({
    key: targetKey,
    expectedRevisionId: currentRead.currentRevisionId,
    text,
    remove: false,
  });
  if (!validated.valid) {
    fail('invalid_configuration', 'Projected configuration failed Core validation.', 1, {
      errors: validated.errors,
    });
  }
  const expectedReadSet = selectReviewedWriteReadSet(currentRead.readSet, validated);

  const { affectedProfiles, maskedOverrides } =
    target === 'catalog'
      ? await inspectAffectedProfiles(client, changedByProvider)
      : {
          affectedProfiles:
            (changedByProvider.get(target.providerId)?.size ?? 0) > 0 ? [target.providerId] : [],
          maskedOverrides: [],
        };

  const requestId = createRequestId();
  const reason = input.reason ?? 'Update model catalog facts from preview.';
  return {
    mode: 'preview',
    targetKey,
    skippedEmptyProviders,
    diff,
    affectedProfiles,
    maskedOverrides,
    expected: {
      key: targetKey,
      text,
      expectedReadSet,
      requestId,
      reason,
    },
  };
}

/**
 * Loads one models.dev-shaped JSON catalog from the fixed upstream URL or a local regular file.
 * Never retries, never substitutes another source, and never sends Core credentials upstream.
 */
async function loadCatalogSource(source, { fail, fetchImpl, maxDecodedBytes, timeoutMs }) {
  let rawText;
  if (source.kind === 'models.dev') {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    try {
      let response;
      try {
        response = await fetchImpl(MODELS_DEV_CATALOG_URL, {
          headers: { accept: 'application/json' },
          signal: controller.signal,
        });
      } catch (error) {
        fail(
          'catalog_fetch_failed',
          `Failed to fetch ${MODELS_DEV_CATALOG_URL}: ${error instanceof Error ? error.message : String(error)}.`,
          1
        );
      }
      if (!response.ok || !response.body) {
        fail(
          'catalog_fetch_failed',
          `Failed to fetch ${MODELS_DEV_CATALOG_URL}: HTTP ${response.status}.`,
          1
        );
      }
      const chunks = [];
      let totalBytes = 0;
      const reader = response.body.getReader();
      const abortPromise = new Promise((_, reject) => {
        const onAbort = () =>
          reject(controller.signal.reason ?? new Error(`Timed out after ${timeoutMs} ms`));
        if (controller.signal.aborted) {
          onAbort();
        } else {
          controller.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), abortPromise]);
          if (done) break;
          const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
          totalBytes += buffer.byteLength;
          if (totalBytes > maxDecodedBytes) {
            await reader.cancel().catch(() => {});
            fail(
              'catalog_source_too_large',
              `Catalog source exceeded the ${maxDecodedBytes}-byte decoded limit.`,
              1
            );
          }
          chunks.push(buffer);
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        if (error?.name === 'CliFailure') throw error;
        fail(
          'catalog_fetch_failed',
          `Failed reading ${MODELS_DEV_CATALOG_URL}: ${error instanceof Error ? error.message : String(error)}.`,
          1
        );
      } finally {
        reader.releaseLock?.();
      }
      rawText = Buffer.concat(chunks).toString('utf8');
    } finally {
      clearTimeout(timer);
    }
  } else {
    let handle;
    try {
      const pathStat = await statPath(source.path);
      if (!pathStat.isFile()) {
        fail('catalog_file_not_regular', `Catalog file ${source.path} must be a regular file.`, 1);
      }
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
      handle = await openFile(source.path, openFlags);
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        fail('catalog_file_not_regular', `Catalog file ${source.path} must be a regular file.`, 1);
      }
      const chunks = [];
      let totalBytes = 0;
      const chunkSize = 64 * 1024;
      while (true) {
        const buf = Buffer.allocUnsafe(chunkSize);
        const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
        if (bytesRead === 0) break;
        totalBytes += bytesRead;
        if (totalBytes > maxDecodedBytes) {
          fail(
            'catalog_source_too_large',
            `Catalog file ${source.path} exceeded the ${maxDecodedBytes}-byte limit.`,
            1
          );
        }
        chunks.push(buf.subarray(0, bytesRead));
      }
      rawText = Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      if (error?.name === 'CliFailure') throw error;
      fail(
        'catalog_file_read_failed',
        `Failed to read catalog file ${source.path}: ${error instanceof Error ? error.message : String(error)}.`,
        1
      );
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    fail(
      'catalog_invalid_json',
      `Catalog source is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
      1
    );
  }
  if (!isPlainObject(parsed)) {
    fail('catalog_invalid_shape', 'Catalog source must be a JSON object keyed by provider.', 1);
  }
  return parsed;
}

/** Projects selected models into strict schema leaves, refusing malformed selected providers and skipping 0-model providers by name. */
function selectAndProjectModels(catalogData, select, fail) {
  const skippedEmptyProviders = [];
  const selectedProviders = {};
  const entries = select
    ? Object.entries(select.providers)
    : Object.keys(catalogData)
        .sort()
        .map((providerKey) => [providerKey, '*']);

  for (const [providerKey, selector] of entries) {
    if (!Object.hasOwn(catalogData, providerKey)) {
      fail('catalog_provider_not_found', `Catalog source has no provider "${providerKey}".`, 1, {
        key: providerKey,
        field: 'provider',
      });
    }
    const providerRaw = catalogData[providerKey];
    if (!isPlainObject(providerRaw)) {
      fail(
        'catalog_provider_invalid',
        `Selected catalog provider "${providerKey}" must be an object.`,
        1,
        { key: providerKey, field: 'provider' }
      );
    }
    if (providerRaw.models === undefined) {
      if (selector === '*') {
        skippedEmptyProviders.push(providerKey);
        continue;
      }
      fail('catalog_model_not_found', `Catalog provider "${providerKey}" has no models map.`, 1, {
        key: providerKey,
        field: 'models',
      });
    }
    if (!isPlainObject(providerRaw.models)) {
      fail(
        'catalog_provider_invalid',
        `Selected catalog provider "${providerKey}" has invalid field models.`,
        1,
        { key: providerKey, field: 'models' }
      );
    }
    const modelsMap = providerRaw.models;
    const availableIds = Object.keys(modelsMap);
    if (availableIds.length === 0 && selector === '*') {
      skippedEmptyProviders.push(providerKey);
      continue;
    }
    const modelIds = selector === '*' ? availableIds.sort() : [...new Set(selector)];
    const projectedModels = {};
    for (const modelId of modelIds) {
      if (!Object.hasOwn(modelsMap, modelId)) {
        fail(
          'catalog_model_not_found',
          `Catalog provider "${providerKey}" has no model "${modelId}".`,
          1,
          { key: `${providerKey}/${modelId}`, field: 'model' }
        );
      }
      projectedModels[modelId] = projectCatalogModel(
        providerKey,
        modelId,
        modelsMap[modelId],
        fail
      );
    }
    if (Object.keys(projectedModels).length > 0) {
      selectedProviders[providerKey] = projectedModels;
    }
  }

  if (Object.keys(selectedProviders).length === 0) {
    fail(
      'catalog_empty_selection',
      skippedEmptyProviders.length > 0
        ? `No models selected; skipped empty providers: ${skippedEmptyProviders.join(', ')}.`
        : 'No models were selected from the catalog source.',
      1,
      { skippedEmptyProviders }
    );
  }
  return { selectedProviders, skippedEmptyProviders: [...new Set(skippedEmptyProviders)].sort() };
}

/** Projects one models.dev entry into strict schema leaves (A1, A2, D9, D13), preserving explicit empty arrays and refusing malformed consumed fields. */
function projectCatalogModel(providerKey, modelId, raw, fail) {
  const key = `${providerKey}/${modelId}`;
  if (!isPlainObject(raw)) {
    fail('catalog_model_invalid', `Selected model "${key}" is not an object.`, 1, {
      key,
      field: 'model',
    });
  }

  if (!isPlainObject(raw.limit)) {
    fail(
      'catalog_missing_required_fact',
      `Selected model "${key}" is missing required field limit.context.`,
      1,
      { key, field: 'limit.context' }
    );
  }
  const context = raw.limit.context;
  if (!Number.isSafeInteger(context) || context <= 0) {
    fail(
      'catalog_missing_required_fact',
      `Selected model "${key}" is missing required positive integer field limit.context.`,
      1,
      { key, field: 'limit.context' }
    );
  }
  const limit = { context };
  if (raw.limit.output !== undefined && raw.limit.output !== 0) {
    if (!Number.isSafeInteger(raw.limit.output) || raw.limit.output < 0) {
      fail('catalog_invalid_fact', `Selected model "${key}" has invalid field limit.output.`, 1, {
        key,
        field: 'limit.output',
      });
    }
    limit.output = raw.limit.output;
  }

  const entry = { limit };
  for (const boolField of ['attachment', 'reasoning', 'temperature', 'tool_call']) {
    if (raw[boolField] === undefined) continue;
    if (typeof raw[boolField] !== 'boolean') {
      fail('catalog_invalid_fact', `Selected model "${key}" has invalid field ${boolField}.`, 1, {
        key,
        field: boolField,
      });
    }
    entry[boolField] = raw[boolField];
  }

  if (raw.family !== undefined) {
    if (typeof raw.family !== 'string' || raw.family.trim().length === 0) {
      fail('catalog_invalid_fact', `Selected model "${key}" has invalid field family.`, 1, {
        key,
        field: 'family',
      });
    }
    entry.family = raw.family;
  }

  if (raw.reasoning_options !== undefined) {
    if (!Array.isArray(raw.reasoning_options)) {
      fail(
        'catalog_invalid_fact',
        `Selected model "${key}" has invalid field reasoning_options.`,
        1,
        { key, field: 'reasoning_options' }
      );
    }
    const projectedOptions = [];
    for (const [index, opt] of raw.reasoning_options.entries()) {
      if (!isPlainObject(opt) || typeof opt.type !== 'string') {
        fail(
          'catalog_invalid_fact',
          `Selected model "${key}" has invalid field reasoning_options[${index}].`,
          1,
          { key, field: `reasoning_options[${index}]` }
        );
      }
      if (opt.type === 'budget_tokens') {
        // Upstream budget_tokens options are intentionally unconsumed by OpenKit.
        continue;
      }
      if (opt.type === 'toggle') {
        projectedOptions.push({ type: 'toggle' });
        continue;
      }
      if (
        opt.type === 'effort' &&
        Array.isArray(opt.values) &&
        opt.values.length > 0 &&
        opt.values.every((v) => typeof v === 'string' && v.length > 0)
      ) {
        projectedOptions.push({ type: 'effort', values: [...opt.values] });
        continue;
      }
      fail(
        'catalog_invalid_fact',
        `Selected model "${key}" has invalid field reasoning_options[${index}].`,
        1,
        { key, field: `reasoning_options[${index}]` }
      );
    }
    entry.reasoning_options = projectedOptions;
  }

  if (raw.modalities !== undefined) {
    if (!isPlainObject(raw.modalities)) {
      fail('catalog_invalid_fact', `Selected model "${key}" has invalid field modalities.`, 1, {
        key,
        field: 'modalities',
      });
    }
    const modalities = {};
    for (const direction of ['input', 'output']) {
      const value = raw.modalities[direction];
      if (value === undefined) continue;
      if (
        !Array.isArray(value) ||
        value.some((item) => typeof item !== 'string' || !VALID_MODALITIES.has(item))
      ) {
        fail(
          'catalog_invalid_fact',
          `Selected model "${key}" has invalid field modalities.${direction}.`,
          1,
          { key, field: `modalities.${direction}` }
        );
      }
      modalities[direction] = [...value];
    }
    if (Object.keys(modalities).length > 0) entry.modalities = modalities;
  }

  if (raw.cost !== undefined) {
    if (!isPlainObject(raw.cost)) {
      fail('catalog_invalid_fact', `Selected model "${key}" has invalid field cost.`, 1, {
        key,
        field: 'cost',
      });
    }
    const cost = {};
    for (const rateField of ['input', 'output', 'cache_read', 'cache_write']) {
      const value = raw.cost[rateField];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail(
          'catalog_invalid_fact',
          `Selected model "${key}" has invalid field cost.${rateField}.`,
          1,
          { key, field: `cost.${rateField}` }
        );
      }
      cost[rateField] = value;
    }
    if (raw.cost.tiers !== undefined) {
      if (!Array.isArray(raw.cost.tiers)) {
        fail('catalog_invalid_tier', `Selected model "${key}" has non-array cost.tiers.`, 1, {
          key,
          field: 'cost.tiers',
        });
      }
      const tiers = [];
      for (const [index, row] of raw.cost.tiers.entries()) {
        if (!isPlainObject(row) || !isPlainObject(row.tier)) {
          fail(
            'catalog_incomplete_tier',
            `Selected model "${key}" is missing valid cost.tiers[${index}].tier.`,
            1,
            { key, field: `cost.tiers[${index}].tier` }
          );
        }
        if (row.tier.type !== 'context') {
          fail(
            'catalog_invalid_tier',
            `Selected model "${key}" has unsupported or missing cost.tiers[${index}].tier.type.`,
            1,
            { key, field: `cost.tiers[${index}].tier.type` }
          );
        }
        const size = row.tier.size;
        if (!Number.isSafeInteger(size) || size < 0) {
          fail(
            'catalog_incomplete_tier',
            `Selected model "${key}" is missing valid cost.tiers[${index}].tier.size.`,
            1,
            { key, field: `cost.tiers[${index}].tier.size` }
          );
        }
        const ratePairs = [
          ['input', 'input'],
          ['output', 'output'],
          ['cache_read', 'cacheRead'],
          ['cache_write', 'cacheWrite'],
        ];
        const converted = { inputTokensAbove: size };
        for (const [sourceField, targetField] of ratePairs) {
          const val = row[sourceField];
          if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
            fail(
              'catalog_incomplete_tier',
              `Selected model "${key}" is missing required field cost.tiers[${index}].${sourceField}.`,
              1,
              { key, field: `cost.tiers[${index}].${sourceField}` }
            );
          }
          converted[targetField] = val;
        }
        tiers.push(converted);
      }
      cost.tiers = tiers;
    }
    if (Object.keys(cost).length > 0) entry.cost = cost;
  }

  return entry;
}

/** Structural JSON equality ignoring object key insertion order while preserving array order. */
function deepEqualJson(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqualJson(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).filter((k) => left[k] !== undefined);
    const rightKeys = Object.keys(right).filter((k) => right[k] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && deepEqualJson(left[key], right[key])
    );
  }
  return false;
}

/** Flattens one metadata entry into a map of leaf path -> value (matching Core's leaf-override semantics). */
function flattenMetadataLeaves(metadata) {
  const leaves = new Map();
  if (!isPlainObject(metadata)) return leaves;
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) continue;
    if ((key === 'limit' || key === 'cost' || key === 'modalities') && isPlainObject(value)) {
      for (const [leaf, nested] of Object.entries(value)) {
        if (nested !== undefined) leaves.set(`${key}.${leaf}`, nested);
      }
    } else {
      leaves.set(key, value);
    }
  }
  return leaves;
}

/** Returns the exact set of metadata leaf paths added, changed, or removed between before and after. */
function changedMetadataLeafPaths(before, after) {
  const beforeLeaves = flattenMetadataLeaves(before);
  const afterLeaves = flattenMetadataLeaves(after);
  const changed = new Set();
  for (const key of new Set([...beforeLeaves.keys(), ...afterLeaves.keys()])) {
    const hadBefore = beforeLeaves.has(key);
    const hasAfter = afterLeaves.has(key);
    if (hadBefore !== hasAfter || !deepEqualJson(beforeLeaves.get(key), afterLeaves.get(key))) {
      changed.add(key);
    }
  }
  return changed;
}

function mergeCatalogDocument(baseDocument, selectedProviders) {
  const nextProviders = structuredClone(baseDocument.providers ?? {});
  const diff = [];
  const changedByProvider = new Map();

  for (const [providerKey, models] of Object.entries(selectedProviders)) {
    const existingModels = nextProviders[providerKey]?.models ?? {};
    const mergedModels = { ...existingModels };
    for (const [modelId, after] of Object.entries(models)) {
      const before = existingModels[modelId] ?? null;
      const changedLeaves =
        before === null
          ? new Set(flattenMetadataLeaves(after).keys())
          : changedMetadataLeafPaths(before, after);
      const status = before === null ? 'added' : changedLeaves.size === 0 ? 'unchanged' : 'updated';
      mergedModels[modelId] = after;
      diff.push({ provider: providerKey, model: modelId, status, before, after });
      if (status !== 'unchanged') {
        const byModel = changedByProvider.get(providerKey) ?? new Map();
        byModel.set(modelId, changedLeaves);
        changedByProvider.set(providerKey, byModel);
      }
    }
    nextProviders[providerKey] = { models: mergedModels };
  }

  return {
    nextDocument: { ...baseDocument, schemaVersion: 1, providers: nextProviders },
    diff,
    changedByProvider,
  };
}

function mergeProviderDocument(baseDocument, selectedProviders, target, fail) {
  const providerEntries = Object.entries(selectedProviders);
  if (providerEntries.length !== 1) {
    fail(
      'invalid_provider_target_selection',
      'Targeting one Provider profile requires selecting models from exactly one source provider.',
      2
    );
  }
  const [sourceProviderKey, models] = providerEntries[0];
  const existingModels = Array.isArray(baseDocument.models) ? [...baseDocument.models] : [];
  const existingSet = new Set(existingModels);
  const nextModels = [...existingModels];
  const nextMetadata = structuredClone(baseDocument.modelMetadata ?? {});
  const diff = [];
  const changedModels = new Map();

  for (const [modelId, after] of Object.entries(models)) {
    let addedMembership = false;
    if (!existingSet.has(modelId)) {
      if (!target.addModels) {
        fail(
          'provider_model_not_listed',
          `Model "${modelId}" is not listed in Provider "${target.providerId}"; set addModels: true to add membership and metadata together.`,
          1,
          { providerId: target.providerId, modelId }
        );
      }
      nextModels.push(modelId);
      existingSet.add(modelId);
      addedMembership = true;
    }
    const before = nextMetadata[modelId] ?? null;
    const changedLeaves =
      before === null
        ? new Set(flattenMetadataLeaves(after).keys())
        : changedMetadataLeafPaths(before, after);
    const status = before === null ? 'added' : changedLeaves.size === 0 ? 'unchanged' : 'updated';
    nextMetadata[modelId] = after;
    diff.push({ provider: sourceProviderKey, model: modelId, status, before, after });
    if (status !== 'unchanged' || addedMembership) {
      changedModels.set(modelId, changedLeaves);
    }
  }

  return {
    nextDocument: {
      ...baseDocument,
      models: nextModels,
      modelMetadata: nextMetadata,
    },
    diff,
    changedByProvider: new Map([[target.providerId, changedModels]]),
  };
}

async function inspectAffectedProfiles(client, changedByProvider) {
  if (changedByProvider.size === 0) return { affectedProfiles: [], maskedOverrides: [] };
  const listed = await client.operations['config.list']({
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
  });
  const affectedProfiles = [];
  const maskedOverrides = [];
  for (const item of listed.items ?? []) {
    if (item.removed) continue;
    const read = await client.operations['config.read']({ key: item.key });
    const profile = read.document;
    if (!isPlainObject(profile)) continue;
    const lookupKey = profile.vendor ?? profile.id;
    const changedModels = changedByProvider.get(lookupKey);
    if (!changedModels) continue;
    const matched = (profile.models ?? []).filter((modelId) => changedModels.has(modelId));
    if (matched.length === 0) continue;
    affectedProfiles.push(profile.id);
    for (const modelId of matched) {
      const changedLeaves = changedModels.get(modelId);
      const overrideLeaves = flattenMetadataLeaves(profile.modelMetadata?.[modelId]);
      const maskedFields = [...overrideLeaves.keys()]
        .filter((leaf) => changedLeaves.has(leaf))
        .sort();
      if (maskedFields.length > 0) {
        maskedOverrides.push({ providerId: profile.id, modelId, fields: maskedFields });
      }
    }
  }
  return { affectedProfiles: affectedProfiles.sort(), maskedOverrides };
}
