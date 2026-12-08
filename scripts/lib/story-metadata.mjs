import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { parseFrontmatter, storyFrontmatterSchema, truthEnvelopeSchema } from './doc-fields.mjs';
import { readContractTargets } from './truth-targets.mjs';

const STORY_ACCEPTANCE_PATH = new URL('../../docs/core/story-acceptance.json', import.meta.url);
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

export const REQUIRED_STORY_SECTIONS = Object.freeze([...storyAcceptance.requiredSections]);
export const OPTIONAL_STORY_SECTIONS = Object.freeze([...storyAcceptance.optionalSections]);

const ANCHOR_ID = /^[AC]-[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const LEGACY_GAP = /^legacy:docs\/specs\/20\d{6}-[a-z0-9_]+\.md(?:#[^\s]+)?$/u;
const UNRESOLVED_GAP = /^unresolved:docs\/core\/(?:[^/]+\/)*[^/]+\.md$/u;

/** Parses one Story through the repository's single YAML metadata reader. */
export function parseStoryDocument(text, sourceName = 'story') {
  const parsed = parseFrontmatter(text);
  if (parsed.kind === 'absent') throw new Error(`${sourceName} is missing front matter.`);
  if (parsed.kind === 'invalid') {
    throw new Error(`${sourceName} ${parsed.errors.join(' ')}`);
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
export function validateStoryBodySections(body, sourceName = 'story') {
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
    if (!REQUIRED_STORY_SECTIONS.includes(section) && !OPTIONAL_STORY_SECTIONS.includes(section)) {
      throw new Error(`${sourceName} has unknown section: ${section}`);
    }
    if (seen.has(section)) throw new Error(`${sourceName} has duplicate section: ${section}`);
    seen.add(section);
  }
  for (const section of REQUIRED_STORY_SECTIONS) {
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

/** Validates one parsed Story, its gap markers, and its owning contract IDs (read unless supplied). */
export function validateStoryDocument(story, repoRoot, sourceName, targetIds = null) {
  validateStoryMetadata(story.metadata, sourceName);
  validateStoryBodySections(story.body, sourceName);
  validateStoryHasNoFencedCode(story.body, sourceName);
  const anchors = parseStoryAnchors(story.metadata, sourceName);
  for (const entry of anchors) validateGapPath(repoRoot, entry, sourceName);
  const ids = targetIds ?? new Set(readContractTargets(repoRoot).map((target) => target.id));
  for (const id of anchors.filter(isAnchorId)) {
    if (!ids.has(id)) throw new Error(`${sourceName} references unknown owning ID: ${id}`);
  }
  deriveStoryEnvelope(story.metadata);
}
