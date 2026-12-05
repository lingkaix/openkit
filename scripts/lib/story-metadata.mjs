import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const requiredStringFields = ['id', 'title', 'persona', 'entrypoint', 'default_tool', 'contracts'];
const requiredBooleanFields = ['requires_real_provider', 'requires_real_codex'];
const requiredNumberFields = ['timeout_seconds'];
const allowedMetadataFields = new Set([
  ...requiredStringFields,
  ...requiredBooleanFields,
  ...requiredNumberFields,
]);

const STORY_ACCEPTANCE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../docs/core/story-acceptance.json'
);
const storyAcceptance = JSON.parse(readFileSync(STORY_ACCEPTANCE_PATH, 'utf8'));

if (
  storyAcceptance.schemaVersion !== 1 ||
  storyAcceptance.kind !== 'openkit-story-acceptance/v1' ||
  typeof storyAcceptance.owner !== 'string' ||
  !Array.isArray(storyAcceptance.requiredSections) ||
  !Array.isArray(storyAcceptance.optionalSections)
) {
  throw new Error('docs/core/story-acceptance.json is not an owned story-acceptance contract.');
}

/** Required story body sections owned by `docs/core/story-acceptance.json`. */
export const REQUIRED_STORY_SECTIONS = Object.freeze([...storyAcceptance.requiredSections]);

/** Optional story body sections owned by `docs/core/story-acceptance.json`. */
export const OPTIONAL_STORY_SECTIONS = Object.freeze([...storyAcceptance.optionalSections]);

/**
 * @typedef {string | number | boolean} StoryMetadataValue
 */

/**
 * @typedef {Record<string, StoryMetadataValue>} StoryMetadata
 */

/**
 * @typedef {object} ParsedStoryDocument
 * @property {StoryMetadata} metadata Story front matter metadata.
 * @property {string} body Markdown body after the front matter block.
 */

/**
 * Parses one story Markdown document with scalar front matter.
 *
 * @param {string} text Markdown story text.
 * @param {string} sourceName Human-readable source name for error messages.
 * @returns {ParsedStoryDocument} Parsed metadata and body.
 * @throws {Error} When front matter is missing or uses unsupported syntax.
 */
export function parseStoryDocument(text, sourceName = 'story') {
  const normalized = text.replace(/\r\n/g, '\n');

  if (!normalized.startsWith('---\n')) {
    throw new Error(`${sourceName} is missing opening front matter delimiter.`);
  }

  const closingIndex = normalized.indexOf('\n---\n', 4);

  if (closingIndex === -1) {
    throw new Error(`${sourceName} is missing closing front matter delimiter.`);
  }

  const frontMatter = normalized.slice(4, closingIndex);
  const body = normalized.slice(closingIndex + '\n---\n'.length);
  const metadata = parseFrontMatter(frontMatter, sourceName);

  return { metadata, body };
}

/**
 * Validates required OpenKit story metadata fields.
 *
 * @param {StoryMetadata} metadata Parsed story metadata.
 * @param {string} sourceName Human-readable source name for error messages.
 * @throws {Error} When required fields are missing or have the wrong type.
 */
export function validateStoryMetadata(metadata, sourceName = 'story') {
  for (const field of requiredStringFields) {
    if (typeof metadata[field] !== 'string' || metadata[field] === '') {
      throw new Error(`${sourceName} is missing required metadata field: ${field}`);
    }
  }

  for (const field of requiredBooleanFields) {
    if (typeof metadata[field] !== 'boolean') {
      throw new Error(`${sourceName} metadata field must be boolean: ${field}`);
    }
  }

  for (const field of requiredNumberFields) {
    if (typeof metadata[field] !== 'number' || !Number.isFinite(metadata[field])) {
      throw new Error(`${sourceName} metadata field must be numeric: ${field}`);
    }
  }

  for (const field of Object.keys(metadata)) {
    if (!allowedMetadataFields.has(field)) {
      throw new Error(`${sourceName} has unknown metadata field: ${field}`);
    }
  }
}

/**
 * Rejects fenced code blocks in a story body.
 *
 * Owned by `docs/core/story-acceptance.json`. Admission: L6 is
 * agent-first by definition, so committed executable detail in story prose is
 * the actor's trajectory fed back through Setup. A story that appears to need
 * it has failed admission, and its proof belongs to an L3 or L4 test.
 *
 * @param {string} body Markdown story body after the front matter block.
 * @param {string} sourceName Human-readable source name for error messages.
 * @returns {void}
 * @throws {Error} When the story body contains a fenced code block.
 */
export function validateStoryHasNoFencedCode(body, sourceName = 'story') {
  for (const [index, line] of body.split('\n').entries()) {
    if (line.trimStart().startsWith('```')) {
      throw new Error(
        `${sourceName} must not contain a fenced code block; line ${index + 1}. Executable detail means the proof is mechanical and belongs to a lower test layer.`
      );
    }
  }
}

/**
 * Parses the comma-separated `contracts` scalar into owning document paths.
 *
 * This helper is the single owner of the scalar list convention; consumers
 * must not split the raw value themselves.
 *
 * @param {StoryMetadata} metadata Parsed story metadata.
 * @param {string} sourceName Human-readable source name for error messages.
 * @returns {string[]} Repository-relative owning document paths.
 * @throws {Error} When the field is missing, empty, or contains empty entries.
 */
export function parseStoryContracts(metadata, sourceName = 'story') {
  const raw = metadata.contracts;

  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${sourceName} is missing required metadata field: contracts`);
  }

  const entries = raw.split(',').map((entry) => entry.trim());

  for (const entry of entries) {
    if (entry === '') {
      throw new Error(`${sourceName} has an empty contracts entry.`);
    }
  }

  return entries;
}

/**
 * Validates the story body against the normative section list.
 *
 * The section list is owned by `docs/core/story-acceptance.json`:
 * every required section must appear exactly once, optional sections may
 * appear once, and no other `##` section is allowed. Section-like lines
 * inside fenced code blocks are ignored.
 *
 * @param {string} body Markdown story body after the front matter block.
 * @param {string} sourceName Human-readable source name for error messages.
 * @throws {Error} When a section is missing, unknown, or duplicated.
 */
export function validateStoryBodySections(body, sourceName = 'story') {
  const seen = new Set();
  let insideFence = false;

  for (const line of body.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      insideFence = !insideFence;
      continue;
    }

    if (insideFence) {
      continue;
    }

    const match = /^## (.+)$/.exec(line);

    if (!match) {
      continue;
    }

    const section = match[1].trim();

    if (!REQUIRED_STORY_SECTIONS.includes(section) && !OPTIONAL_STORY_SECTIONS.includes(section)) {
      throw new Error(`${sourceName} has unknown section: ${section}`);
    }

    if (seen.has(section)) {
      throw new Error(`${sourceName} has duplicate section: ${section}`);
    }

    seen.add(section);
  }

  for (const section of REQUIRED_STORY_SECTIONS) {
    if (!seen.has(section)) {
      throw new Error(`${sourceName} is missing required section: ${section}`);
    }
  }
}

/**
 * Validates one parsed Story document and its repository-owned contracts.
 *
 * @param {ParsedStoryDocument} story Parsed Story document.
 * @param {string} repoRoot Absolute repository root used to resolve contract paths.
 * @param {string} sourceName Human-readable source name for error messages.
 * @returns {void}
 * @throws {Error} When metadata, sections, or an owning contract path or file is invalid.
 */
export function validateStoryDocument(story, repoRoot, sourceName) {
  validateStoryMetadata(story.metadata, sourceName);
  validateStoryBodySections(story.body, sourceName);
  validateStoryHasNoFencedCode(story.body, sourceName);
  const realRepoRoot = realpathSync(repoRoot);

  for (const contractPath of parseStoryContracts(story.metadata, sourceName)) {
    if (/^legacy:docs\/(?:specs|changes|decisions)\/\S+\.md(?:#[^\s]+)?$/u.test(contractPath)) {
      continue;
    }

    const absolutePath = resolve(repoRoot, contractPath);
    const repositoryPath = relative(repoRoot, absolutePath).split(sep).join('/');

    if (
      repositoryPath === '..' ||
      repositoryPath.startsWith('../') ||
      isAbsolute(repositoryPath) ||
      contractPath !== repositoryPath ||
      !/^docs\/core\/(?:[^/]+\/)*[^/]+\.md$/u.test(contractPath)
    ) {
      throw new Error(
        `${sourceName} contract path must be a canonical repository-relative owning document: ${contractPath}`
      );
    }

    if (!existsSync(absolutePath)) {
      throw new Error(`${sourceName} references missing contract document: ${contractPath}`);
    }

    if (
      realpathSync(absolutePath) !== resolve(realRepoRoot, contractPath) ||
      !lstatSync(absolutePath).isFile()
    ) {
      throw new Error(
        `${sourceName} contract document must be a repository-owned regular file: ${contractPath}`
      );
    }
  }
}

/**
 * Parses front matter lines as scalar key-value pairs.
 *
 * @param {string} frontMatter Raw front matter text.
 * @param {string} sourceName Human-readable source name for error messages.
 * @returns {StoryMetadata} Parsed metadata.
 * @throws {Error} When a line is not a scalar key-value pair.
 */
function parseFrontMatter(frontMatter, sourceName) {
  /** @type {StoryMetadata} */
  const metadata = {};
  const lines = frontMatter.split('\n');

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();

    if (line === '' || line.startsWith('#')) {
      continue;
    }

    const match = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line);

    if (!match) {
      throw new Error(
        `${sourceName} front matter must use scalar key-value lines; invalid line ${index + 1}.`
      );
    }

    const [, key, rawValue] = match;
    metadata[key] = parseScalarValue(rawValue);
  }

  return metadata;
}

/**
 * Parses a scalar front matter value.
 *
 * @param {string} rawValue Raw scalar value.
 * @returns {StoryMetadataValue} Parsed scalar.
 */
function parseScalarValue(rawValue) {
  const value = rawValue.trim();

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  if (/^\d+$/.test(value)) {
    return Number(value);
  }

  const quoted = /^(['"])(.*)\1$/.exec(value);

  if (quoted) {
    return quoted[2];
  }

  return value;
}
