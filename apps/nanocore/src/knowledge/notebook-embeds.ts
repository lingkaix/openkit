import { join, resolve } from 'node:path';
import type { KnowledgeMount } from '@openkit/config-schema';
import { allocateEntityId, type KnowledgeOwnerScope } from '@openkit/protocol';
import { LocalStorage, type StorageAccess, type StorageContent } from '@openkit/storage';
import MarkdownIt from 'markdown-it';
import { readKnowledgeMounts } from '../config/knowledge-base.js';
import { NotebookError } from './notebook-error.js';
import type { WorkspaceNotebookSelection } from './notebook-workspace-selection.js';
import { parseOkfDocument, updateOkfFrontmatter } from './okf.js';
import {
  decodeSourcePointer,
  serializeSourcePointer,
  sourceNotebookRoot,
} from './source-pointers.js';

const markdown = new MarkdownIt({ html: false, linkify: false });
markdown.normalizeLink = (target) => target;

/** RFC 3986 page-relative targets within the existing native Source prefix; other embeds stay unavailable. */
export function notebookEmbeddedRawPaths(path: string, content: string): readonly string[] {
  if (path.startsWith('@sources/')) return [];
  const parsed = parseOkfDocument({ path, content });
  if (!parsed.ok) return [];
  const paths = new Set<string>();
  for (const block of markdown.parse(parsed.document.body, {})) {
    for (const token of block.children ?? []) {
      if (token.type !== 'image') continue;
      const target = token.attrGet('src');
      if (typeof target !== 'string' || !target || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target))
        continue;
      try {
        // Reject separators, URI whitespace and above-base traversal before URL normalization can hide them.
        let invalidCharacter = false;
        for (const character of target) {
          const code = character.charCodeAt(0);
          if (code <= 0x20 || code === 0x7f || character === '\\') {
            invalidCharacter = true;
            break;
          }
        }
        if (invalidCharacter || /%2f|%5c/i.test(target)) continue;
        let depth = target.startsWith('/') ? 0 : path.split('/').length;
        let escaped = false;
        for (const part of decodeURIComponent(target.split(/[?#]/, 1)[0]!).split('/')) {
          if (part === '..') {
            if (depth === 0) escaped = true;
            else depth--;
          } else if (part && part !== '.') depth++;
        }
        if (escaped) continue;
        const base = `https://notebook.invalid/pages/${path.split('/').map(encodeURIComponent).join('/')}`;
        const url = new URL(target, base);
        const resolved = decodeURIComponent(url.pathname).slice(1);
        if (
          url.origin === 'https://notebook.invalid' &&
          resolved.startsWith('raw/sources/') &&
          !resolved.split('/').some((part) => !part || part === '.' || part === '..') &&
          !/[\\\0]/.test(resolved)
        )
          paths.add(resolved.slice('raw/'.length));
      } catch {
        // Malformed or out-of-bound destinations confer no Source admission.
      }
    }
  }
  return [...paths].sort();
}

/** Current native Source admission, evaluated again at the publication boundary. */
export interface NotebookEmbedAdmission {
  /** New publication binds the observed version; completed-request replay checks current identity authority only. */
  readonly admitEmbeddedSource?: (sourceId: string, contentDigest?: string) => void;
  readonly admitEmbeddedCapture?: (
    mount: KnowledgeMount,
    knowledgeBaseId: string
  ) => StorageAccess | null;
}

/** Replaces native capture facts while retaining Source identity, governance, annotations and body. */
export function refreshEmbeddedSourcePointer(input: {
  readonly id: string;
  readonly content: string;
  readonly observed: StorageContent;
  readonly capturedAt: string;
  readonly operation: string;
}): string {
  const path = `sources/${input.id}.md`;
  const parsed = parseOkfDocument({ path, content: input.content });
  if (!parsed.ok) throw new NotebookError('recovery_required');
  const contentRef = parsed.document.frontmatter.contentRef;
  if (!contentRef || typeof contentRef !== 'object' || Array.isArray(contentRef))
    throw new NotebookError('recovery_required');
  return updateOkfFrontmatter({
    path,
    content: input.content,
    updates: {
      contentRef: {
        ...contentRef,
        contentDigest: input.observed.reference.contentDigest,
        availability: input.observed.reference.availability,
      },
      byteLength: input.observed.byteLength,
      mediaType: input.observed.mediaType,
      updated_at: input.capturedAt,
      capturedAt: input.capturedAt,
      captureChannel: input.operation,
    },
  });
}

/** Prepares only pointer bytes and digest evidence; original bytes never enter the Notebook tree. */
export async function prepareNotebookEmbeds(input: {
  readonly dataRoot: string;
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
  readonly files: Readonly<Record<string, string>>;
  readonly pointers: Readonly<Record<string, string>>;
  readonly operation: string;
  readonly workspaceSelection?: WorkspaceNotebookSelection;
  readonly revalidate: () => NotebookEmbedAdmission;
  readonly revalidateAsync?: () => Promise<NotebookEmbedAdmission>;
  readonly clearPreparedRevalidate?: () => void;
}) {
  const paths = [
    ...new Set(
      Object.entries(input.files).flatMap(([path, content]) =>
        notebookEmbeddedRawPaths(path, content)
      )
    ),
  ].sort();
  const sourcePointers: Record<string, string> = {};
  const references = new Set<string>();
  const existing: Array<{ id: string; digest: string }> = [];
  const owner = { dataRoot: input.dataRoot, ownerScope: input.ownerScope };
  const pointers = (paths.length ? Object.entries(input.pointers) : []).map(([id, content]) => ({
    id,
    pointer: decodeSourcePointer({
      ownerScope: input.ownerScope,
      knowledgeBaseId: input.knowledgeBaseId,
      scopeSchemaText: input.scopeSchemaText,
      id,
      content,
    }),
  }));
  let storage: LocalStorage | undefined;
  let admittedMount: KnowledgeMount | undefined;
  const checkWithFacts = (facts: NotebookEmbedAdmission) => {
    const access = admittedMount
      ? facts.admitEmbeddedCapture?.(admittedMount, input.knowledgeBaseId)
      : undefined;
    if (admittedMount && !access) throw new NotebookError('invalid_request');
    for (const { id, digest } of existing) {
      if (!facts.admitEmbeddedSource) throw new NotebookError('invalid_request');
      facts.admitEmbeddedSource(id, digest);
    }
    return access;
  };
  const check = () => checkWithFacts(input.revalidate());
  const checkAsync = async () => {
    if (!input.revalidateAsync) return check();
    try {
      return checkWithFacts(await input.revalidateAsync());
    } finally {
      input.clearPreparedRevalidate?.();
    }
  };
  try {
    for (const path of paths) {
      await checkAsync();
      const mounts = readKnowledgeMounts({ dataRoot: input.dataRoot, scope: input.ownerScope });
      const mount = mounts.find((candidate) => candidate.default);
      const root = sourceNotebookRoot(owner);
      // Keep the exact existing native managed mount and sources prefix. No lease or alternate root is inferred.
      if (
        !mount ||
        mount.backend !== 'local' ||
        mount.knowledgeBaseId !== input.knowledgeBaseId ||
        resolve(root, mount.root) !== resolve(root, 'raw') ||
        mounts.some((candidate) => !candidate.default && candidate.name === 'sources')
      )
        continue;
      admittedMount = mount;
      const access = (await checkAsync())!;
      const matches = pointers.filter(
        ({ pointer }) =>
          pointer.fields.contentRef.locator.mount === mount.name &&
          pointer.fields.contentRef.locator.path === path
      );
      if (matches.length > 1) throw new NotebookError('invalid_request');
      const match = matches[0];
      if (match) {
        existing.push({ id: match.id, digest: match.pointer.source.contentDigest });
        await checkAsync();
      }
      if (!storage)
        storage = new LocalStorage({
          mounts: [
            {
              name: mount.name,
              knowledgeBaseId: input.knowledgeBaseId,
              ownerScope: input.ownerScope,
              root: resolve(root, mount.root),
              managed: true,
            },
          ],
          stagingRoot: join(root, '.source-staging'),
        });
      const observed = await storage.stat({
        access,
        locator: { ownerScope: input.ownerScope, mount: mount.name, path },
      });
      await checkAsync();
      if (observed.status !== 'ok') {
        if (match) references.add(`source:${match.id}@${match.pointer.source.contentDigest}`);
        continue;
      }
      if (
        match &&
        match.pointer.source.contentDigest === observed.value.reference.contentDigest &&
        match.pointer.fields.byteLength === observed.value.byteLength &&
        match.pointer.fields.mediaType === observed.value.mediaType &&
        match.pointer.fields.contentRef.availability === observed.value.reference.availability
      ) {
        references.add(`source:${match.id}@${match.pointer.source.contentDigest}`);
        continue;
      }
      // Native pointer additions and refreshes share the existing changed-file bound.
      if (Object.keys(sourcePointers).length >= 256) throw new NotebookError('invalid_request');
      if (match) {
        sourcePointers[match.id] = refreshEmbeddedSourcePointer({
          id: match.id,
          content: input.files[`@sources/${match.id}.md`] ?? match.pointer.content,
          observed: observed.value,
          capturedAt: new Date().toISOString(),
          operation: input.operation,
        });
        references.add(`source:${match.id}@${observed.value.reference.contentDigest}`);
        continue;
      }
      const id = allocateEntityId('ks');
      if (input.pointers[id] !== undefined) throw new NotebookError('invalid_request');
      const now = new Date().toISOString();
      sourcePointers[id] = serializeSourcePointer({
        owner,
        ...(input.workspaceSelection ? { workspaceSelection: input.workspaceSelection } : {}),
        source: {
          id,
          kind: 'document',
          title: path.split('/').at(-1)!,
          uri: null,
          contentDigest: observed.value.reference.contentDigest,
          originatingThreadId: null,
          originatingTurnId: null,
          originatingFileId: null,
          capturedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        fields: {
          contentRef: { ...observed.value.reference, knowledgeBaseId: input.knowledgeBaseId },
          byteLength: observed.value.byteLength,
          mediaType: observed.value.mediaType,
          sourceKind: 'document',
          uri: null,
          capturedAt: now,
          captureChannel: input.operation,
          originatingThreadId: null,
          originatingTurnId: null,
          originatingFileId: null,
        },
      });
      references.add(`source:${id}@${observed.value.reference.contentDigest}`);
    }
    return {
      sourcePointers,
      sourceReferences: [...references].sort(),
      revalidate: check,
    };
  } finally {
    await storage?.close();
  }
}
