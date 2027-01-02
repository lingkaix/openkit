import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { changedFiles } from './changed-lines.mjs';
import { parseFrontmatter, validateFields } from './lib/doc-fields.mjs';

// Rule files that may own an audit record besides a specification: root
// `AGENTS.md` (section DM, Evidence family) and the role contracts. Rules live
// outside `docs/`, so no documentation type classifies them.
const AUDIT_OWNER_RULE_FILES = new Set(['AGENTS.md']);
// The two intent documents are the engineer's documents.
const INTENT_FILES = new Set(['docs/product-vision.md', 'docs/engineering-doctrine.md']);
// Platform references remain a filename enumeration because their members have
// not clustered into a directory yet, and root `AGENTS.md` section DM keeps
// them at the documentation root for discoverability. The enumeration is a
// defect to retire, not a pattern to copy: every other multi-member type below
// classifies by directory, so adding a document there costs no validator edit.
const PLATFORM_REFERENCE_FILES = new Set(['docs/toolchain.md', 'docs/glossary.md']);
const SNAPSHOT_FILES = new Set(['docs/okf-spec-v0.3-snapshot.md']);
const INDEX_FILE = 'docs/INDEX.md';
const DESIGN_STANDARD_FILE = 'DESIGN.md';
const MANUAL_FILE_PATTERN = /^.+\.(?:en|zh)\.md$/u;
const MANUAL_CANONICAL_LANGUAGE = 'en';
const AUDIT_FILE_PATTERN = /^20\d{6}-[a-z0-9_]+\.md$/;
const DECISION_FILE_PATTERN = /^20\d{6}-[a-z0-9_]+\.md$/;
const DECISION_HEADINGS = [
  'Question',
  'Options',
  'Criteria',
  'Choice',
  'Premises',
  'Effects',
  'Reasoning',
];
const ROLE_FILE_PATTERN = /^[a-z][a-z-]*\.md$/;
const MISSING_LINK_TARGET_ERROR = 'documentation link target does not exist';
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s\n]+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^\n)]*\)))?[ \t]*$/gmu;
const REFERENCE_LINK_PATTERN = /!?\[([^\]\n]+)\]\[([^\]\n]*)\]/gu;
const SHORTCUT_REFERENCE_LINK_PATTERN = /!?\[([^\]\n]+)\](?![[(:])/gu;
const CODE_DOC_PATH_PATTERN = /`(docs\/[^`\n]*?(?:\.md(?:#[^`\n]*)?|\/))`/gu;
const CODE_PATH_PATTERN = /`([^`\n]+)`/gu;
const CHANGE_BUNDLE_TARGET_PATTERN = /^docs\/changes\/\d{18}-[a-z0-9_]+\/?$/u;
// A scheme needs at least two characters, so a single letter before the colon stays a repository
// path candidate and is resolved and containment-checked rather than ignored as an external URI.
const EXTERNAL_URI_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]+:/iu;

/**
 * @typedef {object} ClassifiedDocument
 * @property {string} path Repository-relative document path.
 * @property {string} type One documentation-model type identifier.
 */

/**
 * Classifies every Markdown document under `docs/` into the closed type set.
 *
 * The type system is owned by root `AGENTS.md` section DM; this module is
 * its executable projection. Files that fit no type classify as `unknown`.
 *
 * @param {string} repoRoot Repository root.
 * @returns {ClassifiedDocument[]} Classified documents in sorted path order.
 */
export function classifyDocuments(repoRoot) {
  /** @type {ClassifiedDocument[]} */
  const documents = [];

  for (const root of ['docs', join('skills', 'openkit-ops', 'references')]) {
    for (const path of listMarkdownFiles(join(repoRoot, root)).map((absolute) =>
      toRepositoryPath(repoRoot, absolute)
    )) {
      documents.push({ path, type: classifyPath(path) });
    }
  }

  const seen = new Set(documents.map((document) => document.path));
  for (const root of ['apps', 'packages', 'skills']) {
    for (const absolute of listMarkdownFiles(join(repoRoot, root))) {
      if (!absolute.endsWith('/README.md')) continue;
      const path = toRepositoryPath(repoRoot, absolute);
      if (!seen.has(path)) documents.push({ path, type: 'local-guide' });
    }
  }

  if (lstatSync(join(repoRoot, DESIGN_STANDARD_FILE), { throwIfNoEntry: false })?.isFile()) {
    documents.push({ path: DESIGN_STANDARD_FILE, type: classifyPath(DESIGN_STANDARD_FILE) });
  }

  return documents.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Classifies one repository-relative documentation path.
 *
 * @param {string} path Repository-relative documentation path.
 * @returns {string} Documentation type identifier.
 */
function classifyPath(path) {
  const name = path.split('/').at(-1) ?? '';
  const segments = path.split('/');

  if (name === 'README.md' || name === 'AGENTS.md') {
    return 'local-guide';
  }
  if (path === DESIGN_STANDARD_FILE) {
    return 'design-standard';
  }
  if (path === INDEX_FILE) {
    return 'index';
  }
  if (INTENT_FILES.has(path)) {
    return 'intent';
  }
  if (PLATFORM_REFERENCE_FILES.has(path)) {
    return 'platform-reference';
  }
  if (SNAPSHOT_FILES.has(path)) {
    return 'snapshot';
  }
  if (
    segments[0] === 'skills' &&
    segments[1] === 'openkit-ops' &&
    segments[2] === 'references' &&
    segments.length === 4
  ) {
    return 'manual';
  }
  if (segments[1] === 'manual' && segments.length === 3) {
    return 'manual';
  }
  if (segments[1] === 'core' && segments.length === 3) {
    return 'core';
  }
  if (segments[1] === 'audits' && segments.length === 3) {
    return 'audit';
  }
  if (segments[1] === 'decisions' && segments.length === 3 && DECISION_FILE_PATTERN.test(name)) {
    return 'decision';
  }
  if (segments[1] === 'roles' && segments.length === 3 && ROLE_FILE_PATTERN.test(name)) {
    return 'role';
  }
  if (segments[1] === 'cookbooks' && segments.length === 3) {
    return 'cookbook';
  }

  return 'unknown';
}

/**
 * Validates the documentation corpus against the documentation model.
 *
 * Covers closed-set membership, per-type metadata, change-bundle membership,
 * change-record, audit-record, and manual rules, plus specification frontmatter
 * and Implementation Gaps. Story artifacts are owned by
 * `validate-story-schema.mjs`, and index freshness by
 * `generate-doc-index.mjs --check`.
 *
 * @param {string} repoRoot Repository root.
 * @param {{reportUnconverted?: (path: string) => void}} [options] Optional lifecycle report.
 * @returns {string[]} Stable repository-relative validation errors.
 */
export function validateDocModel(repoRoot, options = {}) {
  const errors = [];

  for (const { path, type } of classifyDocuments(repoRoot)) {
    if (type === 'unknown') {
      errors.push(`${path}: unknown documentation type; root AGENTS.md section DM owns the set.`);
      continue;
    }

    const content = readFileSync(join(repoRoot, path), 'utf8');
    const guidePaths = /^(?:apps|packages|skills)\/(?:.*\/)?README\.md$/u.test(path);
    const links = resolveRepositoryDocLinks(repoRoot, path, content, guidePaths);

    validateDocumentationLinkExistence(repoRoot, path, links, errors, guidePaths);

    if (path.startsWith('skills/openkit-ops/')) {
      for (const target of linksOutsideSkillPackage(content))
        errors.push(`${path}: the Skill is packaged without this file; use its address: ${target}`);
    }

    const metadata = parseFrontmatter(content, { type });
    const fieldErrors =
      metadata.kind === 'invalid' ? metadata.errors : validateFields(type, metadata.fields);

    for (const message of fieldErrors) {
      errors.push(`${path}: ${message}`);
    }

    if (type === 'audit') {
      validateAuditRecord(repoRoot, path, links, errors);
    }

    if (type === 'decision') {
      validateDecisionRecord(path, content.slice(metadata.bodyOffset), metadata.fields, errors);
    }

    if (type === 'manual') {
      validateManualPage(repoRoot, path, errors);
    }
  }

  return errors.sort();
}

/**
 * Validates one decision record's supersession fields and fixed body headings.
 *
 * The check is structural: it does not judge whether a reason is true or sufficient.
 *
 * @param {string} path Repository-relative decision-record path.
 * @param {string} content Markdown body after the frontmatter.
 * @param {Record<string, unknown>} fields Parsed frontmatter fields.
 * @param {string[]} errors Mutable validation error list.
 */
function validateDecisionRecord(path, content, fields, errors) {
  if ((fields.status === 'Superseded') !== (fields['superseded-by'] !== undefined)) {
    errors.push(`${path}: only a Superseded decision record names superseded-by, and it must.`);
  }

  const headings = [...content.matchAll(/^##\s+(.+?)\s*$/gmu)].map((match) => match[1]);
  if (headings.join('\n') !== DECISION_HEADINGS.join('\n')) {
    errors.push(
      path +
        ': decision records use exactly the level-two headings ' +
        DECISION_HEADINGS.join(', ') +
        ', in that order.'
    );
  }
}

/**
 * Rejects documentation links whose targets escape or are absent from the repository.
 *
 * @param {string} repoRoot Repository root.
 * @param {string} path Repository-relative documentation path.
 * @param {string[]} links Resolved whole-document links in source order, including repeats.
 * @param {string[]} errors Mutable validation error list.
 */
function validateDocumentationLinkExistence(
  repoRoot,
  path,
  links,
  errors,
  allowDirectories = false
) {
  for (const resolvedPath of links) {
    if (resolvedPath.startsWith('../')) {
      errors.push(
        `${path}: documentation link target resolves outside repository: \`${resolvedPath}\`.`
      );
      continue;
    }

    const target = lstatSync(join(repoRoot, resolvedPath), { throwIfNoEntry: false });
    const validTarget = allowDirectories
      ? target?.isFile() || target?.isDirectory()
      : CHANGE_BUNDLE_TARGET_PATTERN.test(resolvedPath)
        ? target?.isDirectory()
        : target?.isFile();

    if (!validTarget) {
      errors.push(`${path}: ${MISSING_LINK_TARGET_ERROR}: \`${resolvedPath}\`.`);
    }
  }
}

/**
 * Scans exact second-level headings and masks Markdown non-link contexts without moving offsets.
 *
 * @param {string} content Markdown document content.
 * @param {boolean} [allPaths] Preserve concrete code-path citations as well as docs paths.
 * @returns {{
 *   headings: {index: number, length: number, name: string}[],
 *   maskedContent: string,
 *   sectionContent: string
 * }} Headings and same-length content with code and comments replaced by spaces.
 */
export function scanSecondLevelHeadings(content, allPaths = false) {
  const headings = [];
  const maskedLines = [];
  let fenceCharacter = null;
  let fenceLength = 0;
  let offset = 0;
  const listContentIndents = [];
  const uncommentedContent = content.replace(/<!--[\s\S]*?-->/gu, (comment) =>
    comment.replace(/[^\n\r]/gu, ' ')
  );

  for (const rawLine of uncommentedContent.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const leadingWhitespace = /^[ \t]*/u.exec(line)?.[0] ?? '';
    const indentation = leadingWhitespace.replace(/\t/gu, '    ').length;
    const listMarker = /^([ \t]*)(?:[-+*]|\d{1,9}[.)])([ \t]+)/u.exec(line);

    if (line.trim() !== '') {
      while (
        listContentIndents.length > 0 &&
        indentation < listContentIndents[listContentIndents.length - 1]
      ) {
        listContentIndents.pop();
      }
    }

    const parentContentIndent = listContentIndents.at(-1);
    const listItem =
      listMarker &&
      (indentation <= 3 ||
        (parentContentIndent !== undefined &&
          indentation >= parentContentIndent &&
          indentation <= parentContentIndent + 3))
        ? listMarker
        : null;

    if (listItem) {
      const contentIndent = listItem[0].replace(/\t/gu, '    ').length;
      if (listContentIndents.at(-1) !== contentIndent) {
        listContentIndents.push(contentIndent);
      }
    }

    const fenceCandidate = /^([ \t]*)(`{3,}|~{3,})(.*)$/u.exec(line);
    const listContentIndent = listContentIndents.at(-1);
    const fenceIndent = fenceCandidate?.[1].replace(/\t/gu, '    ').length;
    const fence =
      fenceCandidate &&
      ((listContentIndent === undefined && fenceIndent <= 3) ||
        (listContentIndent !== undefined &&
          fenceIndent >= listContentIndent &&
          fenceIndent <= listContentIndent + 3))
        ? fenceCandidate
        : null;
    let fenced = fenceCharacter !== null;

    if (fence) {
      const marker = fence[2];
      const suffix = fence[3];

      if (
        fenceCharacter !== null &&
        marker[0] === fenceCharacter &&
        marker.length >= fenceLength &&
        suffix.trim() === ''
      ) {
        fenceCharacter = null;
        fenceLength = 0;
      } else if (fenceCharacter === null && !(marker[0] === '`' && suffix.includes('`'))) {
        fenced = true;
        fenceCharacter = marker[0];
        fenceLength = marker.length;
      }
    }

    const indentedCode =
      fenceCharacter === null &&
      !listItem &&
      indentation >= 4 &&
      (listContentIndent === undefined || indentation >= listContentIndent + 4);

    if (!fenced && !indentedCode && fenceCharacter === null) {
      const heading = /^##\s+(.+?)\s*$/u.exec(line);

      if (heading) {
        const name = heading[1].replace(/[ \t]+#+[ \t]*$/u, '').trim();
        headings.push({ index: offset, length: heading[0].length, name });
      }
    }

    maskedLines.push(fenced || indentedCode ? ' '.repeat(rawLine.length) : rawLine);
    offset += rawLine.length + 1;
  }

  const sectionContent = maskedLines.join('\n');
  const maskedContent = sectionContent.replace(/(`+)([^`\n]*?)\1/gu, (span, _ticks, body) => {
    const target = body.split(/[?#]/u, 1)[0];
    const repositoryPath =
      body.startsWith('docs/') &&
      isConcreteRepositoryTarget(target) &&
      (target.endsWith('.md') || CHANGE_BUNDLE_TARGET_PATTERN.test(target));

    return repositoryPath || (allPaths && isCodePath(target)) ? span : ' '.repeat(span.length);
  });

  return { headings, maskedContent, sectionContent };
}

/**
 * Resolves repository-document links in Markdown content to repository-relative paths.
 *
 * @param {string} repoRoot Repository root.
 * @param {string} path Repository-relative path of the document containing the links.
 * @param {string} content Markdown content whose repository-document links should be resolved.
 * @param {boolean} [allPaths] Include linked code files and directories.
 * @param {boolean} [codePaths] Include inline code pointers in Implementation sections.
 * @returns {string[]} Repository-relative document paths in source order.
 */
function resolveRepositoryDocLinks(repoRoot, path, content, allPaths = false, codePaths = false) {
  const { maskedContent } = scanSecondLevelHeadings(content, codePaths);
  const targets = [];
  const definitions = new Map();

  targets.push(...readInlineLinkTargets(maskedContent));

  for (const match of maskedContent.matchAll(
    codePaths ? CODE_PATH_PATTERN : CODE_DOC_PATH_PATTERN
  )) {
    if (!codePaths || isCodePath(match[1])) targets.push(match[1]);
  }

  for (const match of maskedContent.matchAll(REFERENCE_DEFINITION_PATTERN)) {
    const label = normalizeReferenceLabel(match[1]);
    if (!definitions.has(label)) {
      definitions.set(label, match[2] ?? match[3]);
    }
  }

  for (const match of maskedContent.matchAll(REFERENCE_LINK_PATTERN)) {
    const target = definitions.get(normalizeReferenceLabel(match[2] || match[1]));
    if (target) {
      targets.push(target);
    }
  }

  for (const match of maskedContent.matchAll(SHORTCUT_REFERENCE_LINK_PATTERN)) {
    const target = definitions.get(normalizeReferenceLabel(match[1]));
    if (target) {
      targets.push(target);
    }
  }

  return targets.flatMap((target) => {
    const fragmentIndex = target.search(/[?#]/u);
    const withoutFragment = fragmentIndex === -1 ? target : target.slice(0, fragmentIndex);

    if (
      !withoutFragment ||
      withoutFragment.startsWith('//') ||
      EXTERNAL_URI_SCHEME_PATTERN.test(withoutFragment) ||
      !isConcreteRepositoryTarget(withoutFragment)
    ) {
      return [];
    }

    let destination = withoutFragment;
    try {
      destination = decodeURIComponent(withoutFragment);
    } catch {
      // Invalid escapes remain literal path text and still undergo existence checks.
    }

    const resolvedPath = toRepositoryPath(
      repoRoot,
      /^(?:docs|apps|packages|skills)\//u.test(destination) ||
        (codePaths && /^(?:scripts|tests|containers)\//u.test(destination))
        ? resolve(repoRoot, destination)
        : resolve(repoRoot, dirname(path), destination)
    );

    if (
      !allPaths &&
      !resolvedPath.endsWith('.md') &&
      !CHANGE_BUNDLE_TARGET_PATTERN.test(resolvedPath)
    ) {
      return [];
    }

    return [resolvedPath.replace(/\/$/u, '')];
  });
}

/**
 * Distinguishes inline code-path citations from commands, identifiers and wire names.
 *
 * @param {string} target Inline-code text without a query or fragment.
 * @returns {boolean} Whether the span names a concrete repository path.
 */
function isCodePath(target) {
  return (
    isConcreteRepositoryTarget(target) &&
    !/[\s`]/u.test(target) &&
    !target.startsWith('/') &&
    /^(?:\.{1,2}\/|[\w.-]+\/|[\w.-]+\.(?:md|mjs|cjs|js|jsx|ts|tsx|json|jsonc|yaml|yml|toml|rs|sh|css|html|svg|png|ico|sql)$)/u.test(
      target
    )
  );
}

/**
 * Lists concrete inline Markdown link targets after masking non-link contexts.
 *
 * External URIs, placeholders, and backtick `docs/` citations are omitted.
 * Packaged operator references use this for required sibling links.
 *
 * @param {string} content Markdown content.
 * @returns {string[]} Link destinations without fragments, in source order.
 */
export function listInlineMarkdownLinkTargets(content) {
  const { maskedContent } = scanSecondLevelHeadings(content);
  const targets = [];

  for (const target of readInlineLinkTargets(maskedContent)) {
    const fragmentIndex = target.search(/[?#]/u);
    const withoutFragment = fragmentIndex === -1 ? target : target.slice(0, fragmentIndex);

    if (
      !withoutFragment ||
      withoutFragment.startsWith('//') ||
      EXTERNAL_URI_SCHEME_PATTERN.test(withoutFragment) ||
      !isConcreteRepositoryTarget(withoutFragment)
    ) {
      continue;
    }

    targets.push(withoutFragment);
  }

  return targets;
}

/**
 * Lists the links of a guide in the operations Skill that its package cannot hold.
 *
 * @param {string} content Markdown content.
 * @returns {string[]} Link destinations outside the package, in source order.
 */
export function linksOutsideSkillPackage(content) {
  return listInlineMarkdownLinkTargets(content).filter((target) =>
    /^(?:\/|docs\/|\.\.\/)/u.test(target)
  );
}

/**
 * Reads inline Markdown link destinations, including balanced parentheses.
 *
 * @param {string} content Markdown content with non-link contexts already masked.
 * @returns {string[]} Link destinations in source order.
 */
function readInlineLinkTargets(content) {
  const targets = [];
  let cursor = 0;

  while (true) {
    const opening = content.indexOf('](', cursor);
    if (opening === -1) {
      break;
    }
    cursor = opening;
    const lineStart = content.lastIndexOf('\n', cursor) + 1;
    let labelOpen = -1;
    let labelDepth = 0;
    for (let index = cursor - 1; index >= lineStart; index -= 1) {
      if (content[index] === ']') {
        labelDepth += 1;
      } else if (content[index] === '[' && labelDepth > 0) {
        labelDepth -= 1;
      } else if (content[index] === '[') {
        labelOpen = index;
        break;
      }
    }
    if (labelOpen === -1) {
      cursor += 2;
      continue;
    }

    let index = cursor + 2;
    while (content[index] === ' ' || content[index] === '\t') {
      index += 1;
    }

    let target = null;
    if (content[index] === '<') {
      const close = content.indexOf('>', index + 1);
      if (close !== -1 && !content.slice(index + 1, close).includes('\n')) {
        target = content.slice(index + 1, close);
      }
      index = close === -1 ? content.length : close + 1;
    } else {
      const start = index;
      let depth = 0;
      let destinationEnd = -1;

      for (; index < content.length && content[index] !== '\n'; index += 1) {
        const character = content[index];
        if (character === '\\') {
          index += 1;
        } else if (character === '(') {
          depth += 1;
        } else if (character === ')' && depth > 0) {
          depth -= 1;
        } else if (character === ')' && depth === 0) {
          destinationEnd = index;
          break;
        } else if (/\s/u.test(character) && depth === 0) {
          destinationEnd = index;
          break;
        }
      }

      if (destinationEnd > start && depth === 0) {
        target = content.slice(start, destinationEnd);
      }
    }

    const whitespaceStart = index;
    while (content[index] === ' ' || content[index] === '\t') {
      index += 1;
    }
    if (index > whitespaceStart && /["'(]/u.test(content[index])) {
      const titleClose = content[index] === '(' ? ')' : content[index];
      for (index += 1; index < content.length && content[index] !== '\n'; index += 1) {
        if (content[index] === '\\') {
          index += 1;
        } else if (content[index] === titleClose) {
          index += 1;
          break;
        }
      }
      while (content[index] === ' ' || content[index] === '\t') {
        index += 1;
      }
    }
    if (target !== null && content[index] === ')') {
      targets.push(target);
      cursor = index + 1;
      continue;
    }

    cursor += 2;
  }

  return targets;
}

/**
 * Distinguishes concrete repository paths from documentation placeholders.
 *
 * @param {string} target Markdown link or code-path target without a fragment.
 * @returns {boolean} Whether the target can name one concrete repository artifact.
 */
function isConcreteRepositoryTarget(target) {
  if (/[*<>[\]{}$]/u.test(target)) {
    return false;
  }

  return !/(?:^|\/)YYYYMMDD-/u.test(target);
}

/**
 * Normalizes a Markdown reference label for case-insensitive lookup.
 *
 * @param {string} label Reference label.
 * @returns {string} Normalized reference label.
 */
function normalizeReferenceLabel(label) {
  return label.trim().replace(/\s+/gu, ' ').toLowerCase();
}

/**
 * Validates one user manual's mandatory language suffix and canonical sibling.
 *
 * Manuals are the one localized type: every page states its language, and a
 * translation may not exist without the canonical English page it projects.
 *
 * @param {string} repoRoot Repository root.
 * @param {string} path Repository-relative manual path.
 * @param {string[]} errors Mutable validation error list.
 */
function validateManualPage(repoRoot, path, errors) {
  const name = path.split('/').at(-1) ?? '';

  if (!MANUAL_FILE_PATTERN.test(name)) {
    errors.push(`${path}: user manual filenames require an .en.md or .zh.md language suffix.`);
    return;
  }

  const language = name.split('.').at(-2);

  if (language === MANUAL_CANONICAL_LANGUAGE) {
    return;
  }

  const canonical = path.replace(/\.[a-z]{2}\.md$/u, `.${MANUAL_CANONICAL_LANGUAGE}.md`);

  if (!lstatSync(join(repoRoot, canonical), { throwIfNoEntry: false })?.isFile()) {
    errors.push(`${path}: a translated manual requires its canonical \`${canonical}\` sibling.`);
  }
}

/**
 * Validates one audit record's filename and generating-specification link.
 *
 * @param {string} path Repository-relative audit record path.
 * @param {string[]} links Resolved whole-document links in source order, including repeats.
 * @param {string[]} errors Mutable validation error list.
 */
function validateAuditRecord(repoRoot, path, links, errors) {
  const name = path.split('/').at(-1) ?? '';

  if (!AUDIT_FILE_PATTERN.test(name)) {
    errors.push(`${path}: audit record filenames use YYYYMMDD-short_name.md.`);
    return;
  }

  const legacyOwner =
    /`legacy:docs\/specs\/[^`\n]+\.md`|\((?:\.\.\/)*specs\/[^)\n]+\.md(?:#[^)\n]*)?\)|\(legacy:docs\/specs\/[^)\n]+\.md(?:#[^)\n]*)?\)/u;
  const hasOwnerLink =
    links.some((resolvedPath) => {
      const type = classifyPath(resolvedPath);
      return type === 'role' || AUDIT_OWNER_RULE_FILES.has(resolvedPath);
    }) || legacyOwner.test(readFileSync(join(repoRoot, path), 'utf8'));

  if (!hasOwnerLink) {
    errors.push(
      `${path}: audit records must link their generating archived specification or rule owner.`
    );
  }
}

/**
 * Lists Markdown files below one directory recursively.
 *
 * @param {string} directory Absolute directory path.
 * @returns {string[]} Absolute Markdown file paths.
 */
function listMarkdownFiles(directory) {
  if (!existsSync(directory)) {
    return [];
  }

  /** @type {string[]} */
  const paths = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      paths.push(...listMarkdownFiles(path));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      paths.push(path);
    }
  }

  return paths;
}

/**
 * Converts an absolute path into a slash-delimited repository-relative path.
 *
 * @param {string} repoRoot Repository root.
 * @param {string} path Absolute path.
 * @returns {string} Repository-relative path.
 */
function toRepositoryPath(repoRoot, path) {
  return relative(repoRoot, path).split('\\').join('/');
}

/** gov-docs-eval ceiling: `wc -w` of the adopted root, plus 10%, rounded up. */
export const ROOT_WORD_CEILING = 5715;

/**
 * Counts words in the root rule file with `wc -w`.
 *
 * @param {string} repoRoot Repository root.
 * @returns {number} Word count of `AGENTS.md`.
 */
export function countRootWords(repoRoot) {
  const output = execFileSync('wc', ['-w', 'AGENTS.md'], { cwd: repoRoot, encoding: 'utf8' });
  const count = Number(output.trim().split(/\s+/)[0]);
  if (!Number.isInteger(count)) throw new Error(`wc -w AGENTS.md returned no count: ${output}`);
  return count;
}

/**
 * Returns the ceiling failure, or an empty list when the root file is within it.
 *
 * @param {string} repoRoot Repository root.
 * @returns {string[]} Error messages.
 */
export function rootWordCeilingErrors(repoRoot) {
  const count = countRootWords(repoRoot);
  if (count <= ROOT_WORD_CEILING) return [];
  return [`AGENTS.md has ${count} words, above the gov-docs-eval ceiling of ${ROOT_WORD_CEILING}`];
}

/** Root rule-file byte limit: leaves room for nested `AGENTS.md` files and clients with unmeasured load limits. */
export const ROOT_BYTE_LIMIT = 16384;

/**
 * Returns the byte-limit failure, or an empty list when the root file is strictly below it.
 *
 * @param {string} repoRoot Repository root.
 * @returns {string[]} Error messages.
 */
export function rootByteLimitErrors(repoRoot) {
  const bytes = readFileSync(join(repoRoot, 'AGENTS.md')).byteLength;
  if (bytes < ROOT_BYTE_LIMIT) return [];
  return [
    `AGENTS.md has ${bytes} UTF-8 bytes; it must stay below ${ROOT_BYTE_LIMIT}. Move text that does not fit to a file that AGENTS.md references or to its owning role or guide file.`,
  ];
}

/** Check the active command surface, leaving historical decisions and audits intact. */
export function changedGuidanceErrors(repoRoot, env) {
  const errors = [];
  const active = (path) =>
    path !== 'scripts/repo-init.sh' &&
    !/^docs\/(?:decisions|audits)\//u.test(path) &&
    (/\.md$/u.test(path) ||
      /^(?:scripts|containers|\.github\/workflows)\//u.test(path) ||
      /(?:^|\/)(?:package\.json|Dockerfile[^/]*)$/u.test(path));
  const command =
    /(?:^|[;&|`"']|\b(?:run:|RUN|exec|env|command:))\s*(?:\$\s+)?mise\s+(?:exec\s+--|run)\s+[^\s`"']/u;
  for (const { path, text, lines } of changedFiles(repoRoot, active, env)) {
    const content = text.split('\n');
    for (const line of lines) {
      if (command.test(content[line - 1]))
        errors.push(`${path}:${line}: TC-2 put the mise shims on PATH and invoke pnpm directly`);
    }
    if (path.endsWith('.md') && lines.size) {
      for (const line of softBreaks(text))
        if (lines.has(line) || lines.has(line + 1))
          errors.push(`${path}:${line}: T-3 keep the paragraph on one source line`);
    }
  }
  return errors;
}

/** Markdown paragraph tokens distinguish ordinary wrapping from tables, fences and explicit breaks. */
function* softBreaks(text) {
  const require = createRequire(new URL('../apps/nanocore/', import.meta.url));
  const MarkdownIt = require('markdown-it');
  const body = text.replace(/^---\r?\n[\s\S]*?\n---\r?\n/u, (header) =>
    header.replace(/[^\n]/gu, '')
  );
  const tokens = new MarkdownIt().parse(body, {});
  for (const [i, token] of tokens.entries()) {
    if (token.type !== 'inline' || tokens[i - 1]?.type !== 'paragraph_open') continue;
    let line = token.map[0] + 1;
    for (const child of token.children) {
      if (child.type === 'softbreak') yield line;
      if (child.type === 'hardbreak' || child.type === 'softbreak') line++;
    }
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const repoRoot = resolve(dirname(scriptPath), '..');
  const errors = [
    ...changedGuidanceErrors(repoRoot),
    ...rootByteLimitErrors(repoRoot),
    ...rootWordCeilingErrors(repoRoot),
    ...validateDocModel(repoRoot, {
      reportUnconverted: process.argv.includes('--report-unconverted')
        ? (path) => console.warn(`${path}: Implementation Gaps not yet converted (report only).`)
        : undefined,
    }),
  ];

  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Validated documentation model (${classifyDocuments(repoRoot).length} documents).`);
  }
}
