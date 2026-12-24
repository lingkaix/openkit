import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseFrontmatter, storyFrontmatterSchema, truthEnvelopeSchema } from './doc-fields.mjs';
import { admit, parseRepoJson, readRepoFile, truthError } from './repo-reader.mjs';
import { corePromiseTargets, readContractTargets } from './truth-targets.mjs';

const IMPLEMENTATION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const STORY_ACCEPTANCE = 'docs/core/story-acceptance.json';

/** Validates the owned Story acceptance table text. */
export function parseStoryAcceptance(text) {
  const table = parseRepoJson(STORY_ACCEPTANCE, text);
  if (
    table?.schemaVersion !== 1 ||
    table.kind !== 'openkit-story-acceptance/v1' ||
    typeof table.owner !== 'string' ||
    !Array.isArray(table.requiredSections) ||
    !Array.isArray(table.optionalSections)
  ) {
    throw truthError('schema', STORY_ACCEPTANCE, 'is not an owned story-acceptance contract');
  }
  return table;
}

/** Reads the Story acceptance table at call time through the confined repository reader. */
export function readStoryAcceptance(root) {
  const text = readRepoFile(root, STORY_ACCEPTANCE);
  if (text === null)
    throw truthError(
      admit(root, STORY_ACCEPTANCE) === 'missing' ? 'missing' : 'unsupported',
      STORY_ACCEPTANCE,
      'entry, not read'
    );
  return parseStoryAcceptance(text);
}

const ANCHOR_ID = /^[AC]-[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const LEGACY_GAP = /^legacy:docs\/specs\/20\d{6}-[a-z0-9_]+\.md(?:#[^\s]+)?$/u;
const UNRESOLVED_GAP = /^unresolved:docs\/core\/(?:[^/]+\/)*[^/]+\.md$/u;

/** Parses one Story through the repository's single YAML metadata reader. */
export function parseStoryDocument(text, sourceName = 'story') {
  const parsed = parseFrontmatter(text);
  if (parsed.kind === 'absent') throw truthError('schema', sourceName, 'is missing front matter.');
  if (parsed.kind === 'invalid') {
    throw truthError('parse', sourceName, parsed.errors.join(' '));
  }
  return { metadata: parsed.fields, body: text.slice(parsed.bodyOffset) };
}

function issues(result) {
  return result.error.issues
    .map((issue) => `${issue.path.join('.') || 'metadata'}: ${issue.message}`)
    .join('; ');
}

/** Validates the closed authored Story schema and returns no value when valid. */
export function validateStoryMetadata(metadata, sourceName = 'story') {
  const result = storyFrontmatterSchema.safeParse(metadata);
  if (!result.success) throw new Error(`${sourceName} ${issues(result)}`);
}

/** Returns authored anchor and gap entries without splitting or filtering them elsewhere. */
export function parseStoryAnchors(metadata, sourceName = 'story') {
  const anchors = metadata.anchors;
  if (!Array.isArray(anchors)) throw new Error(`${sourceName} is missing required anchors.`);
  for (const entry of anchors) validateAnchorEntry(entry, sourceName);
  return [...anchors];
}

/** True when an anchors entry is an authored truth ID rather than a gap marker. */
export function isAnchorId(entry) {
  return ANCHOR_ID.test(entry);
}

function validateAnchorEntry(entry, sourceName) {
  if (ANCHOR_ID.test(entry) || LEGACY_GAP.test(entry) || UNRESOLVED_GAP.test(entry)) return;
  throw new Error(
    `${sourceName} anchors entry must be an anchor/contract ID, legacy gap, or unresolved gap: ${entry}`
  );
}

/** Derives the canonical envelope; anchors remain the only authored trace source. */
export function deriveStoryEnvelope(metadata) {
  const envelope = {
    id: metadata.id,
    kind: metadata.kind,
    owner: metadata.owner,
    level: metadata.level,
    enforced_by: metadata.enforced_by,
    traces: metadata.anchors.filter(isAnchorId),
    premises: metadata.premises,
    status: metadata.status,
  };
  const result = truthEnvelopeSchema.safeParse(envelope);
  if (!result.success) throw new Error(`derived story envelope is invalid: ${issues(result)}`);
  return envelope;
}

/** Rejects fenced code in Story prose. */
export function validateStoryHasNoFencedCode(body, sourceName = 'story') {
  for (const [index, line] of body.split('\n').entries()) {
    if (line.trimStart().startsWith('```')) {
      throw new Error(
        `${sourceName} must not contain a fenced code block; line ${index + 1}. Executable detail means the proof is mechanical and belongs to a lower test layer.`
      );
    }
  }
}

/** Validates the owned Story body section list. */
export function validateStoryBodySections(
  body,
  sourceName = 'story',
  acceptance = readStoryAcceptance(IMPLEMENTATION_ROOT)
) {
  const required = acceptance.requiredSections;
  const optional = acceptance.optionalSections;
  const seen = new Set();
  let insideFence = false;
  for (const line of body.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;
    const match = /^## (.+)$/.exec(line);
    if (!match) continue;
    const section = match[1].trim();
    if (!required.includes(section) && !optional.includes(section)) {
      throw new Error(`${sourceName} has unknown section: ${section}`);
    }
    if (seen.has(section)) throw new Error(`${sourceName} has duplicate section: ${section}`);
    seen.add(section);
  }
  for (const section of required) {
    if (!seen.has(section))
      throw new Error(`${sourceName} is missing required section: ${section}`);
  }
}

function validateGapPath(repoRoot, entry, sourceName) {
  if (!entry.startsWith('unresolved:')) return;
  const path = entry.slice('unresolved:'.length);
  const absolutePath = resolve(repoRoot, path);
  const repositoryPath = relative(repoRoot, absolutePath).split(sep).join('/');
  if (
    repositoryPath === '..' ||
    repositoryPath.startsWith('../') ||
    isAbsolute(repositoryPath) ||
    path !== repositoryPath ||
    !existsSync(absolutePath) ||
    realpathSync(absolutePath) !== resolve(realpathSync(repoRoot), path) ||
    !lstatSync(absolutePath).isFile()
  ) {
    throw new Error(`${sourceName} unresolved gap path is not a repository Core document: ${path}`);
  }
}

/** Validates one parsed Story, its gap markers, and its owning contract and Core promise IDs (read unless supplied). */
export function validateStoryDocument(
  story,
  repoRoot,
  sourceName,
  targetIds = null,
  acceptance = null
) {
  validateStoryMetadata(story.metadata, sourceName);
  validateStoryBodySections(story.body, sourceName, acceptance ?? readStoryAcceptance(repoRoot));
  validateStoryHasNoFencedCode(story.body, sourceName);
  const anchors = parseStoryAnchors(story.metadata, sourceName);
  for (const entry of anchors) validateGapPath(repoRoot, entry, sourceName);
  const ids =
    targetIds ??
    new Set(
      [...readContractTargets(repoRoot), ...corePromiseTargets(repoRoot)].map((target) => target.id)
    );
  for (const id of anchors.filter(isAnchorId)) {
    if (!ids.has(id)) throw new Error(`${sourceName} references unknown owning ID: ${id}`);
  }
  deriveStoryEnvelope(story.metadata);
}
