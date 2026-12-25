import { Document, isMap, parseDocument } from 'yaml';

const DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION = 'openkit-scope-knowledge-schema-v2';
const REQUIRED_SCOPED_KNOWLEDGE_FEATURES = [
  'openkit.knowledge-owner-scope.v1',
  'openkit.knowledge-git-notebook.v1',
] as const;

interface OkfFraming {
  readonly frontmatter: string | null;
  readonly body: string;
  readonly unclosed: boolean;
}

/** Splits one OKF Markdown document into frontmatter and body without validating profile fields. */
function splitOkfDocument(content: string): OkfFraming {
  if (!content.startsWith('---\n')) {
    return { body: content, frontmatter: null, unclosed: false };
  }
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) {
    return { body: '', frontmatter: '', unclosed: true };
  }
  return {
    body: content.slice(end + '\n---\n'.length),
    frontmatter: content.slice(4, end),
    unclosed: false,
  };
}

/** Normalizes body text for title/body editors while keeping an empty body empty. */
function normalizeEditableBody(body: string): string {
  if (body.length === 0) return body;
  return body.endsWith('\n') ? body.slice(0, -1) : body;
}

/** Ensures persisted OKF body bytes end with one trailing newline when non-empty. */
function serializeBody(body: string): string {
  if (body.length === 0) return body;
  return body.endsWith('\n') ? body : `${body}\n`;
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
  const framing = splitOkfDocument(content);
  if (framing.frontmatter === null || framing.unclosed) return null;
  try {
    const document = parseDocument(framing.frontmatter, { uniqueKeys: true, schema: 'core' });
    if (document.errors.length > 0 || !isMap(document.contents)) return null;
    const state: unknown = document.toJS({ maxAliasCount: 50 }).status;
    return isKnowledgePageState(state) ? state : null;
  } catch {
    // The exact diff stays readable even when the YAML cannot be converted for the label.
    return null;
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
  if (input.title !== undefined) document.set('title', input.title);
  if (input.state !== undefined) {
    document.set('status', input.state);
  }
  const serialized = document.toString({ lineWidth: 0 });
  const body = input.body !== undefined ? serializeBody(input.body) : framing.body;
  return `---\n${serialized}---\n${body}`;
}

/** Builds complete scoped OKF 0.3 bytes for one new human-authored Knowledge page. */
export function composeUserAuthoredKnowledgePage(input: {
  workspaceId: string;
  path: string;
  title: string;
  body: string;
  state?: KnowledgePageState;
  sourceRefs?: readonly string[];
  timestamp?: string;
  actorId?: string;
}): string {
  const timestamp = input.timestamp ?? new Date().toISOString();
  const state = input.state ?? 'stable';
  const document = new Document({
    type: 'KnowledgePage',
    title: input.title,
    status: state,
    sources: (input.sourceRefs ?? []).map((resource) => ({ resource })),
    generated: { by: input.actorId ? `human:${input.actorId}` : 'human:web', at: timestamp },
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
