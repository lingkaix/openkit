import { createHash } from 'node:crypto';
import {
  composeUserAuthoredKnowledgePage,
  type KnowledgePageState,
  patchKnowledgePageTitleBody,
} from '../screens/workspace/knowledge-okf';

/** Computes the canonical page digest for fixtures and assertions. */
export function knowledgePageContentDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** Builds one list-compatible Notebook page fixture with optional display fields for UI tests. */
export function knowledgeNotebookPageFixture(input: {
  id: string;
  title: string;
  body: string;
  workspaceId: string;
  timestamp: string;
  path?: string;
  contentDigest?: string;
  extraFrontmatterLine?: string;
  state?: KnowledgePageState;
}) {
  const path = input.path ?? `notes/${input.id}.md`;
  let content = composeUserAuthoredKnowledgePage({
    workspaceId: input.workspaceId,
    path,
    title: input.title,
    body: input.body,
    ...(input.state ? { state: input.state } : {}),
  });
  if (input.extraFrontmatterLine) {
    content = content.replace(
      'x-openkit-review-state: user-authored',
      `${input.extraFrontmatterLine}\nx-openkit-review-state: user-authored`
    );
  }
  const contentDigest = input.contentDigest ?? knowledgePageContentDigest(content);
  return {
    id: input.id,
    path,
    content,
    contentDigest,
    updatedAt: input.timestamp,
    title: input.title,
    body: input.body,
  };
}

/** Returns an updated page fixture with new title/body/state while retaining other frontmatter. */
export function knowledgeNotebookPageWithEdits(
  page: {
    path: string;
    content: string;
    id: string;
    title: string;
    body: string;
    updatedAt: string;
  },
  edits: { title?: string; body?: string; state?: KnowledgePageState; timestamp?: string }
) {
  const content = patchKnowledgePageTitleBody({
    path: page.path,
    content: page.content,
    ...edits,
  });
  return {
    id: page.id,
    path: page.path,
    content,
    contentDigest: knowledgePageContentDigest(content),
    updatedAt: edits.timestamp ?? page.updatedAt,
    title: edits.title ?? page.title,
    body: edits.body ?? page.body,
  };
}
