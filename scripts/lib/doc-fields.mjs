import { isMap, isScalar, isSeq, parseAllDocuments, visit } from 'yaml';
import { z } from 'zod';

/**
 * Documentation metadata field contract.
 *
 * This module owns the documentation metadata fields (root `AGENTS.md` DM-9):
 * the vocabulary, the per-type required and optional sets, and every canonical
 * value set below. `tests/doc-fields.test.mjs` decides its behavior.
 *
 * The contract has a three-layer
 * design: YAML frontmatter as the syntax layer, a flat subset of strings and
 * string arrays as the schema layer, and loud validation as the parse layer.
 * This module is the single reader of documentation metadata in the repository,
 * so no validator or generator holds a metadata pattern of its own.
 *
 * A document without an opening frontmatter delimiter returns an explicit
 * absent result. Per-type validation decides whether that absence is allowed.
 */

const FRONTMATTER_DELIMITER = '---';
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

const DECISION_STATUS_VALUES = ['Accepted', 'Superseded'];

const freeText = z.string();
/** Non-empty lifecycle text after surrounding whitespace is removed. */
const nonEmptyText = z.string().trim().min(1);
const dateText = z.string().regex(DATE_PATTERN);
const acceptedStatusValue = z.string().pipe(z.enum(['Accepted']));
const tokenTree = z.lazy(() =>
  z
    .record(z.string().min(1), z.union([nonEmptyText, tokenTree]))
    .refine((value) => Object.keys(value).length > 0, {
      message: 'token mapping must not be empty',
    })
);
const NESTED_MAPPING_FIELDS_BY_TYPE = {
  'design-standard': new Set(['tokens']),
};

// Core model, role contract, intent, platform reference, and manual documents share one row of
// the per-type table, as do audit records, findings reports, cookbooks, external
// snapshots, and local guides. Sharing the schema object keeps the rows from
// drifting apart.
const acceptedStatusFields = z.strictObject({
  date: dateText.optional(),
  status: acceptedStatusValue,
  updated: dateText.optional(),
});
const optionalStatusFields = z.strictObject({
  date: dateText.optional(),
  status: freeText.optional(),
});

/**
 * Per-type field schemas, exported so a consumer can compose rather than
 * re-derive the contract. Keys are the documentation types of
 * `scripts/validate-doc-model.mjs`.
 *
 * @type {Record<string, import('zod').ZodObject>}
 */
const truthKindValues = [
  'principle',
  'rule',
  'anchor',
  'contract',
  'story',
  'test',
  'decision',
  'premise',
  'playbook',
  'finding',
  'projection',
];
const truthStatusPattern = /^(?:active|pending|retired|superseded-by:.+)$/u;
const stringList = z.array(nonEmptyText);

/** Canonical truth envelope shared by every truth-unit carrier. */
export const truthEnvelopeSchema = z.strictObject({
  id: nonEmptyText,
  kind: z.enum(truthKindValues),
  owner: nonEmptyText,
  level: z.enum(['L0', 'L1', 'L2']),
  enforced_by: stringList,
  traces: stringList,
  premises: stringList,
  status: z.string().regex(truthStatusPattern),
});

/**
 * Authored Story metadata. `anchors` is the sole authored upward trace; the
 * generator derives canonical `traces` from its resolvable IDs, so `traces` is
 * deliberately absent from this closed carrier schema.
 */
export const storyFrontmatterSchema = z.strictObject({
  id: nonEmptyText,
  kind: z.literal('story'),
  owner: nonEmptyText,
  level: z.enum(['L0', 'L1', 'L2']),
  enforced_by: stringList,
  premises: stringList,
  status: z.string().regex(truthStatusPattern),
  title: nonEmptyText,
  persona: nonEmptyText,
  entrypoint: nonEmptyText,
  default_tool: nonEmptyText,
  timeout_seconds: z.number().int().min(0),
  requires_real_provider: z.boolean(),
  requires_real_codex: z.boolean(),
  anchors: z.array(nonEmptyText).min(1),
});

export const fieldSchemas = {
  audit: optionalStatusFields,
  cookbook: optionalStatusFields,
  core: z.strictObject({ date: dateText.optional(), status: acceptedStatusValue }),
  // `scripts/validate-doc-model.mjs` checks that only a Superseded record names `superseded-by`.
  decision: z.strictObject({
    date: dateText,
    decider: nonEmptyText,
    discussion: nonEmptyText.optional(),
    id: nonEmptyText,
    level: nonEmptyText,
    ruling: nonEmptyText,
    status: z.string().pipe(z.enum(DECISION_STATUS_VALUES)),
    'superseded-by': nonEmptyText.optional(),
    supersedes: nonEmptyText.optional(),
  }),
  'design-standard': z.strictObject({
    canonical: nonEmptyText,
    kind: z.literal('design.md'),
    name: nonEmptyText,
    sources: z.array(nonEmptyText).min(1),
    status: acceptedStatusValue,
    tokens: tokenTree,
    updated: dateText,
  }),
  'platform-reference': acceptedStatusFields,
  index: z.strictObject({}),
  intent: acceptedStatusFields,
  'local-guide': optionalStatusFields,
  role: acceptedStatusFields,
  manual: acceptedStatusFields,
  snapshot: optionalStatusFields,
};

const VOCABULARY = new Set(
  Object.values(fieldSchemas).flatMap((schema) => Object.keys(schema.shape))
);

/**
 * @typedef {object} ParsedFields
 * @property {'frontmatter'|'absent'|'invalid'} kind How the metadata
 * was read. `absent` means the document states no metadata at all, which is a
 * result rather than an empty mapping; `invalid` means it could not be read.
 * @property {Record<string, unknown>} fields Field mapping, empty unless the
 * kind is `frontmatter`. Frontmatter values carry whatever YAML 1.2 core typing
 * produced, so an implicitly typed value stays visible.
 * @property {number} bodyOffset Character offset of the content after the
 * metadata, `0` when there is none.
 * @property {string[]} errors Syntax and allowed-subset failures, empty unless
 * the kind is `invalid`. Each names the offending construct; the caller adds
 * the document path.
 */

/**
 * Reads one document's metadata fields.
 *
 * Frontmatter is a YAML block between `---` delimiters at the top of the file,
 * parsed by the `yaml` package at its default YAML 1.2 core schema. A document
 * with no frontmatter block returns an explicit absent result.
 *
 * @param {string} content Markdown document content.
 * @param {{type?: string}} [options] Optional document type for type-owned nested mappings.
 * @returns {ParsedFields} Typed read result; never throws on bad input.
 */
export function parseFrontmatter(content, options = {}) {
  const lines = content.split('\n');

  if (lines[0].trim() !== FRONTMATTER_DELIMITER) {
    return { bodyOffset: 0, errors: [], fields: {}, kind: 'absent' };
  }

  const closing = lines.findIndex(
    (line, index) => index > 0 && line.trim() === FRONTMATTER_DELIMITER
  );

  if (closing === -1) {
    return {
      bodyOffset: 0,
      errors: [
        `metadata block is unterminated; a \`${FRONTMATTER_DELIMITER}\` line must close it.`,
      ],
      fields: {},
      kind: 'invalid',
    };
  }

  // Preserve the final line ending so YAML receives a complete LF or CRLF block.
  const blockStart = offsetAfterLine(lines, 0);
  const blockEnd = offsetAfterLine(lines, closing - 1);
  const nestedMappingFields = options.type
    ? NESTED_MAPPING_FIELDS_BY_TYPE[options.type]
    : undefined;
  const { errors, fields } = readFrontmatterBlock(
    content.slice(blockStart, blockEnd),
    nestedMappingFields
  );

  if (errors.length > 0) {
    return { bodyOffset: 0, errors, fields: {}, kind: 'invalid' };
  }

  return { bodyOffset: offsetAfterLine(lines, closing), errors, fields, kind: 'frontmatter' };
}

/**
 * Parses one frontmatter block and enforces the allowed value subset.
 *
 * The subset is flat scalars and arrays of strings, plus nested string-mapping
 * trees only on fields owned by a document type in `NESTED_MAPPING_FIELDS_BY_TYPE`.
 * A construct outside it is legal YAML, so it is reported by name rather than as
 * a syntax failure.
 *
 * @param {string} block YAML text between the delimiters.
 * @param {Set<string>} [nestedMappingFields] Top-level field names permitted to carry nested string mappings.
 * @returns {{fields: Record<string, unknown>, errors: string[]}} Parse result.
 */
function readFrontmatterBlock(block, nestedMappingFields) {
  const documents = parseAllDocuments(block);

  if (documents.length > 1) {
    return { errors: [outsideSubset('a multi-document stream')], fields: {} };
  }
  if (documents.length === 0) {
    return { errors: [], fields: {} };
  }

  const [document] = documents;
  const errors = document.errors.map((error) =>
    error.code === 'DUPLICATE_KEY'
      ? `metadata has duplicate keys: ${duplicateKeyNames(document).join(', ')}.`
      : `metadata YAML is malformed: ${firstLine(error.message)}`
  );

  visit(document, {
    Alias(_key, node) {
      errors.push(outsideSubset(`an alias \`*${node.source}\``));
    },
    Node(_key, node) {
      if (node.anchor) {
        errors.push(outsideSubset(`an anchor \`&${node.anchor}\``));
      }
    },
  });

  if (errors.length > 0) {
    return { errors, fields: {} };
  }
  if (document.contents === null) {
    return { errors, fields: {} };
  }
  if (!isMap(document.contents)) {
    return { errors: ['metadata must be a mapping of fields to values.'], fields: {} };
  }

  /** @type {Record<string, unknown>} */
  const fields = {};

  for (const pair of document.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
      errors.push(outsideSubset('a non-string field name'));
      continue;
    }

    const key = pair.key.value;

    if (isMap(pair.value)) {
      if (nestedMappingFields?.has(key)) {
        fields[key] = readNestedStringMap(pair.value, key, errors);
      } else {
        errors.push(outsideSubset(`a nested mapping at \`${key}\``));
      }
    } else if (isSeq(pair.value)) {
      if (pair.value.items.some((item) => isMap(item))) {
        errors.push(outsideSubset(`an array of mappings at \`${key}\``));
      } else if (pair.value.items.some((item) => isSeq(item))) {
        errors.push(outsideSubset(`a nested sequence in the array at \`${key}\``));
      } else if (
        pair.value.items.some((item) => isScalar(item) && typeof item.value !== 'string')
      ) {
        errors.push(outsideSubset(`a non-string scalar in the array at \`${key}\``));
      } else if (pair.value.items.every((item) => isScalar(item))) {
        fields[key] = pair.value.items.map((item) => item.value);
      } else {
        errors.push(outsideSubset(`an unsupported array value at \`${key}\``));
      }
    } else if (isScalar(pair.value)) {
      fields[key] = pair.value.value;
    } else {
      fields[key] = null;
    }
  }

  return errors.length > 0 ? { errors, fields: {} } : { errors, fields };
}

/**
 * Reads a nested YAML mapping whose keys and leaf values are strings.
 *
 * @param {import('yaml').YAMLMap} mapNode Parsed YAML mapping node.
 * @param {string} path Dotted field path for diagnostics.
 * @param {string[]} errors Mutable validation error list.
 * @returns {Record<string, unknown>} Plain nested mapping of string values.
 */
function readNestedStringMap(mapNode, path, errors) {
  /** @type {Record<string, unknown>} */
  const result = {};

  for (const pair of mapNode.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
      errors.push(outsideSubset(`a non-string field name in \`${path}\``));
      continue;
    }

    const childPath = `${path}.${pair.key.value}`;

    if (isMap(pair.value)) {
      result[pair.key.value] = readNestedStringMap(pair.value, childPath, errors);
    } else if (isScalar(pair.value) && typeof pair.value.value === 'string') {
      result[pair.key.value] = pair.value.value;
    } else if (isSeq(pair.value)) {
      errors.push(outsideSubset(`an array inside the nested mapping at \`${childPath}\``));
    } else {
      errors.push(outsideSubset(`a non-string scalar at \`${childPath}\``));
    }
  }

  return result;
}

/**
 * Names the keys a frontmatter block states more than once.
 *
 * The `yaml` diagnostic reports the position of a duplicate rather than its
 * name, so the name is read back from the parsed pairs.
 *
 * @param {import('yaml').Document} document Parsed frontmatter document.
 * @returns {string[]} Backticked duplicate key names.
 */
function duplicateKeyNames(document) {
  if (!isMap(document.contents)) {
    return [];
  }

  const seen = new Set();
  const duplicates = new Set();

  for (const pair of document.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
      continue;
    }
    if (seen.has(pair.key.value)) {
      duplicates.add(`\`${pair.key.value}\``);
    }

    seen.add(pair.key.value);
  }

  return [...duplicates];
}

/**
 * Validates one document's fields against its type's contract.
 *
 * Reports unknown fields, fields the type does not permit, missing required
 * fields, values outside a canonical set, values of the wrong shape, and values
 * implicitly coerced away from string. Messages name the field and, for a
 * coercion, the received type; the caller prefixes the document path.
 *
 * @param {string} type Documentation type key of {@link fieldSchemas}.
 * @param {Record<string, unknown>} fields Field mapping from
 * {@link parseFrontmatter}.
 * @returns {string[]} Validation messages in declaration order.
 * @throws {TypeError} When the type is outside the closed type set.
 */
export function validateFields(type, fields) {
  const schema = fieldSchemas[type];

  if (schema === undefined) {
    throw new TypeError(
      `unknown documentation type "${type}"; root AGENTS.md section DM owns the set.`
    );
  }

  const result = schema.safeParse(fields);

  if (result.success) {
    return [];
  }

  const messages = [];

  for (const issue of result.error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        messages.push(
          VOCABULARY.has(key)
            ? `field \`${key}\` is not permitted on a ${type} document.`
            : `unknown field \`${key}\`; scripts/lib/doc-fields.mjs owns the closed vocabulary.`
        );
      }
      continue;
    }

    const key = String(issue.path[0]);
    const value = fields[key];

    if (value === undefined) {
      messages.push(`\`${key}\` is required.`);
    } else if (issue.code === 'invalid_type') {
      if (issue.expected === 'array') {
        messages.push(
          `\`${key}\` must be an array of non-empty strings; received ${valueType(value)}.`
        );
      } else if (issue.expected === 'record' || issue.expected === 'object') {
        messages.push(
          `\`${key}\` must be a mapping of non-empty string values; received ${valueType(value)}.`
        );
      } else {
        messages.push(
          `\`${key}\` must be a string; received ${valueType(value)} ` +
            `\`${JSON.stringify(value)}\`. Quote the value in the document.`
        );
      }
    } else if (issue.code === 'invalid_format') {
      messages.push(`\`${key}\` must use YYYY-MM-DD; found "${value}".`);
    } else if (issue.code === 'too_small' && Array.isArray(value)) {
      messages.push(`\`${key}\` must contain at least one non-empty string.`);
    } else if (issue.code === 'custom') {
      messages.push(`\`${key}\` ${issue.message}.`);
    } else {
      messages.push(`\`${key}\` must use one canonical value; found "${value}".`);
    }
  }

  return messages;
}

/**
 * Names the JavaScript type a metadata value carries.
 *
 * @param {unknown} value Metadata value.
 * @returns {string} Type name used in validation messages.
 */
function valueType(value) {
  if (value === null) {
    return 'null';
  }

  return Array.isArray(value) ? 'array' : typeof value;
}

/**
 * Phrases one allowed-subset violation.
 *
 * @param {string} construct Offending construct, named.
 * @returns {string} Validation message.
 */
function outsideSubset(construct) {
  return (
    `metadata uses ${construct}, which is outside the allowed subset of strings ` +
    'and arrays of strings.'
  );
}

/**
 * Keeps the first line of a `yaml` diagnostic, dropping its source excerpt.
 *
 * @param {string} message Diagnostic message.
 * @returns {string} First line.
 */
function firstLine(message) {
  return message.split('\n')[0];
}

/**
 * Computes the offset after one line, including its newline when present.
 *
 * @param {string[]} lines Document lines.
 * @param {number} index Line index.
 * @returns {number} Character offset bounded by the document content.
 */
function offsetAfterLine(lines, index) {
  let offset = 0;

  for (let cursor = 0; cursor <= index; cursor += 1) {
    offset += lines[cursor].length;
    if (cursor < lines.length - 1) {
      offset += 1;
    }
  }

  return offset;
}
