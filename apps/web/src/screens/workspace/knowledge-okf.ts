import { editedKnowledgeText } from '@openkit/knowledge-ui';
import { Document, isMap, parseDocument } from 'yaml';

const DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION = 'openkit-scope-knowledge-schema-v2';
const REQUIRED_SCOPED_KNOWLEDGE_FEATURES = [
  'openkit.knowledge-owner-scope.v1',
  'openkit.knowledge-git-notebook.v1',
] as const;

interface OkfFraming {
  readonly prefix: string;
  readonly frontmatter: string | null;
  readonly body: string;
  readonly unclosed: boolean;
}

/** Splits one OKF Markdown document into frontmatter and body without validating profile fields. */
function splitOkfDocument(content: string): OkfFraming {
  if (!content.startsWith('---\n')) {
    return { prefix: '', body: content, frontmatter: null, unclosed: false };
  }
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) {
    return { prefix: '', body: '', frontmatter: '', unclosed: true };
  }
  const bodyStart = end + '\n---\n'.length;
  return {
    prefix: content.slice(0, bodyStart),
    body: content.slice(bodyStart),
    frontmatter: content.slice(4, end),
    unclosed: false,
  };
}

/** Normalizes body text for title/body editors while keeping an empty body empty. */
function normalizeEditableBody(body: string): string {
  return body.replace(/\r?\n$/, '');
}

/** Ensures persisted OKF body bytes end with one trailing newline when non-empty. */
function serializeBody(body: string): string {
  if (body.length === 0) return body;
  return body.endsWith('\n') ? body : `${body}\n`;
}

/**
 * Restores the single trailing newline that `normalizeEditableBody` stripped from the original
 * body so multi-LF endings and no-LF endings survive an edit byte for byte.
 */
function serializePatchedBody(body: string, originalBody: string): string {
  if (body.length === 0) return body;
  if (originalBody.length === 0) return serializeBody(body);
  return editedKnowledgeText(originalBody, originalBody.endsWith('\n') ? `${body}\n` : body);
}

/** OKF 0.3 page lifecycle statuses the Notebook UI may select. */
export const KNOWLEDGE_PAGE_STATES = ['draft', 'stable', 'deprecated'] as const;

/** One selectable OKF 0.3 page lifecycle status. */
export type KnowledgePageState = (typeof KNOWLEDGE_PAGE_STATES)[number];

/** Reports whether one value is a selectable OKF 0.3 page lifecycle status. */
export function isKnowledgePageState(value: unknown): value is KnowledgePageState {
  return typeof value === 'string' && (KNOWLEDGE_PAGE_STATES as readonly string[]).includes(value);
}

/** Reads the governed OKF 0.3 lifecycle status from complete candidate bytes for Proposal review. */
export function readKnowledgePageLifecycle(content: string): KnowledgePageState | null {
  return readPageHeader(content)?.state ?? null;
}

/** An editable map can omit status. Incomplete YAML must remain correctable as text. */
export function readPageHeader(content: string) {
  const framing = splitOkfDocument(content);
  if (framing.frontmatter === null || framing.unclosed) return;
  try {
    const document = parseDocument(framing.frontmatter, { uniqueKeys: true, schema: 'core' });
    if (document.errors.length > 0 || !isMap(document.contents)) return;
    const state: unknown = document.toJS({ maxAliasCount: 50 }).status;
    return { state: isKnowledgePageState(state) ? state : null };
  } catch {
    return;
  }
}

/** Reads human title, body, OKF type, lifecycle status and generated timestamp from complete page bytes. */
export function readKnowledgePageDisplay(
  path: string,
  content: string
): {
  title: string;
  body: string;
  type: string | null;
  state: KnowledgePageState | null;
  updatedAt: string | null;
} {
  const framing = splitOkfDocument(content);
  if (framing.frontmatter === null || framing.unclosed) {
    return {
      title: path,
      body: normalizeEditableBody(framing.body),
      type: null,
      state: null,
      updatedAt: null,
    };
  }
  const document = parseDocument(framing.frontmatter, { uniqueKeys: true, schema: 'core' });
  const frontmatter = document.toJS({ maxAliasCount: 50 });
  const record =
    frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter)
      ? (frontmatter as Record<string, unknown>)
      : {};
  const title = typeof record.title === 'string' ? record.title : path;
  const type = typeof record.type === 'string' ? record.type : null;
  const state = isKnowledgePageState(record.status) ? record.status : null;
  const generated =
    record.generated && typeof record.generated === 'object' && !Array.isArray(record.generated)
      ? (record.generated as Record<string, unknown>)
      : null;
  const updatedAt =
    generated && typeof generated.at === 'string' && generated.at.length > 0 ? generated.at : null;
  return { title, body: normalizeEditableBody(framing.body), type, state, updatedAt };
}

/** Updates only managed title, body and/or lifecycle status while retaining all other frontmatter keys. */
export function patchKnowledgePageTitleBody(input: {
  path: string;
  content: string;
  title?: string;
  body?: string;
  state?: KnowledgePageState;
}): string {
  const framing = splitOkfDocument(input.content);
  if (framing.frontmatter === null || framing.unclosed) {
    throw new Error('Knowledge page bytes cannot be edited because frontmatter is invalid.');
  }
  const document = parseDocument(framing.frontmatter, { uniqueKeys: true, schema: 'core' });
  if (document.errors.length > 0) {
    throw new Error('Knowledge page bytes cannot be edited because frontmatter YAML is invalid.');
  }
  const body =
    input.body !== undefined ? serializePatchedBody(input.body, framing.body) : framing.body;
  if (input.title === undefined && input.state === undefined) {
    return `${framing.prefix}${body}`;
  }
  if (input.title !== undefined) document.set('title', input.title);
  if (input.state !== undefined) {
    document.set('status', input.state);
  }
  const serialized = document.toString({ lineWidth: 0 });
  return `---\n${serialized}---\n${body}`;
}

/**
 * Builds complete scoped OKF 0.3 bytes for one new human-authored Knowledge page.
 * Core stamps `generated.by` and `generated.at` from the authenticated edit actor.
 */
export function composeUserAuthoredKnowledgePage(input: {
  workspaceId: string;
  path: string;
  title: string;
  body: string;
  state?: KnowledgePageState;
  sourceRefs?: readonly string[];
}): string {
  const state = input.state ?? 'stable';
  const document = new Document({
    type: 'KnowledgePage',
    title: input.title,
    status: state,
    sources: (input.sourceRefs ?? []).map((resource) => ({ resource })),
    'x-openkit-schema-version': DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
    'x-openkit-scope': { kind: 'workspace', workspaceId: input.workspaceId },
    'x-openkit-required-features': [...REQUIRED_SCOPED_KNOWLEDGE_FEATURES],
    'x-openkit-review-state': 'user-authored',
    'x-openkit-sensitivity': 'normal',
    'x-openkit-freshness': 'unknown',
  });
  const frontmatter = document.toString({ lineWidth: 0 });
  return `---\n${frontmatter}---\n${serializeBody(input.body)}`;
}
