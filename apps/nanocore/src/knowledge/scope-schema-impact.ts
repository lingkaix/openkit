import { setImmediate as yieldToMain } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { PreviewKnowledgeSchemaResponse } from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import {
  type NotebookIndexProjectionInput,
  projectWorkspaceKnowledgeIndexes,
  type WorkspaceKnowledgeIndexes,
} from './notebook-index-projection.js';
import {
  type ParseScopeKnowledgeSchemaResult,
  parseOkfDocument,
  validateScopeKnowledgeSchema,
} from './okf.js';

/*
 * What a candidate Scope Schema does to the content that a notebook already has. The computation
 * reads and stores nothing. The caller decides which content counts.
 */

type SchemaRecord = PreviewKnowledgeSchemaResponse['records'][number];

/** How many files one step checks before other work gets its turn. */
const FILES_PER_STEP = 8;

/** Reduces an error to what a report says: its code and the field, never the content. */
export const schemaDiagnostics = (
  errors: readonly { readonly code: string; readonly field?: string | undefined }[]
): SchemaRecord['diagnostics'] =>
  errors.map(({ code, field }) => ({ code, ...(field === undefined ? {} : { field }) }));

/**
 * Checks each page and Source, by its path, against a candidate schema.
 *
 * A record that fails is an invalid draft when it does not count as Knowledge anyway.
 */
export async function checkSchemaRecords(
  workspaceId: string,
  files: ReadonlyMap<string, string>,
  candidate: ParseScopeKnowledgeSchemaResult
): Promise<SchemaRecord[]> {
  const records: SchemaRecord[] = [];
  for (const [path, content] of files) {
    const parsed = parseOkfDocument({ path, content });
    const { errors } =
      parsed.ok && candidate.ok
        ? validateScopeKnowledgeSchema(parsed.document, candidate.schema, {
            kind: 'workspace',
            workspaceId,
          })
        : parsed.ok
          ? candidate
          : parsed;
    const state = parsed.document?.frontmatter.openkit_status;
    records.push({
      path,
      status:
        errors.length === 0
          ? 'valid'
          : state === 'draft' || state === 'invalid'
            ? 'invalid-draft'
            : 'needs-review',
      diagnostics: schemaDiagnostics(errors),
    });
    if (records.length % FILES_PER_STEP === 0) await yieldToMain();
  }
  return records.sort((left, right) => compareCodeUnits(left.path, right.path));
}

interface IndexImpact {
  readonly id: 'validation' | 'source-references' | 'links';
  readonly changes: boolean;
  /** Whether something that people find now would be lost. */
  readonly needsReview: boolean;
}

/** Compares the indexes of a notebook under its own schema with those under a candidate. */
export async function previewSchemaIndexImpact(
  notebook: Omit<NotebookIndexProjectionInput, 'scopeSchemaText'> & {
    readonly scopeSchemaText: string;
  },
  candidateSchemaText: string,
  candidateIsValid: boolean
): Promise<{
  readonly before: WorkspaceKnowledgeIndexes;
  readonly after: WorkspaceKnowledgeIndexes;
  readonly impact: readonly IndexImpact[];
}> {
  const before = await projectWorkspaceKnowledgeIndexes(notebook);
  const after = await projectWorkspaceKnowledgeIndexes({
    ...notebook,
    scopeSchemaText: candidateSchemaText,
  });
  const isLost = <T>(was: readonly T[], is: readonly T[], key: (entry: T) => string) => {
    const kept = new Set(is.map(key));
    return was.some((entry) => !kept.has(key(entry)));
  };
  const row = (
    id: IndexImpact['id'],
    was: readonly unknown[],
    is: readonly unknown[],
    lost: boolean
  ): IndexImpact => ({
    id,
    changes: !isDeepStrictEqual(was, is),
    needsReview: !candidateIsValid || lost,
  });
  const found = ({ records }: WorkspaceKnowledgeIndexes) =>
    records.filter(({ indexed }) => indexed);
  return {
    before,
    after,
    impact: [
      row(
        'validation',
        before.records,
        after.records,
        isLost(found(before), found(after), ({ conceptId }) => conceptId)
      ),
      row(
        'source-references',
        before.references,
        after.references,
        isLost(before.references, after.references, JSON.stringify)
      ),
      row('links', before.edges, after.edges, isLost(before.edges, after.edges, JSON.stringify)),
    ],
  };
}
