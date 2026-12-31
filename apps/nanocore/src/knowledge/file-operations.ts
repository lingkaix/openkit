import type { WorkSources } from '../history/source-lineage-read.js';
import {
  defineOwnerFileOperations,
  type FileWorkerErrorCode,
} from '../storage/file-worker-protocol.js';
import type { knowledgeFileHandlers } from './file-handlers.js';
import type { NotebookCommitMetadata } from './notebook.js';
import type { NotebookErrorCode } from './notebook-error.js';
import type { KnowledgeConformance, KnowledgeValidationError, OkfDocument } from './okf.js';

/** Result of off-Main Knowledge package original installation (always includes partial tracking). */
export interface FileWorkerInstallPackageFilesResult {
  readonly ok: boolean;
  readonly copied: readonly string[];
  readonly createdDirectories: readonly string[];
  readonly totalBytesWritten: number;
  readonly code?: FileWorkerErrorCode | undefined;
  readonly message?: string | undefined;
}

/** One searchable Knowledge page projected strictly inside the file worker (no page body on Main). */
export interface FileWorkerKnowledgeSearchMatch {
  readonly id: string;
  readonly title: string;
  readonly matched: boolean;
  readonly origins: WorkSources;
}

/** The validation of one notebook candidate, done inside the file worker. */
export interface FileWorkerNotebookValidation {
  /** Present only for a valid candidate that requested a credential check. */
  readonly reviewRequired?: boolean;
  readonly changedPaths: readonly string[];
  readonly removedPaths: readonly string[];
  readonly sourceReferences: readonly string[];
  readonly errors: readonly {
    readonly pageId: string;
    readonly code: string;
    readonly target?: string;
  }[];
  readonly diagnosticsTruncated: boolean;
}

/** Off-Main suppression impact analysis (citing pages, navigation rewrites, confirmation digest). */
export interface FileWorkerSuppressionImpact {
  readonly action: 'memory.forget' | 'knowledge.notebook.mask' | 'knowledge.server.mask';
  readonly affected: {
    readonly citingPageIds: readonly string[];
    readonly overviewEntriesRemoved: number;
    readonly logEntriesRemoved: number;
  };
  readonly notice: string;
  readonly confirmationDigest: string;
  readonly navigationChanges: Readonly<Record<string, string>>;
}

/** Content that its owner refuses. The asking thread throws the same Notebook error. */
export interface FileWorkerNotebookRefusal {
  readonly refused: NotebookErrorCode;
}

/** One stored notebook page, parsed and hashed inside the file worker. */
export interface FileWorkerStoredNotebookPage {
  readonly id: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly document: OkfDocument | null;
  readonly sensitivity: string | null;
  readonly isSensitive: boolean;
  readonly sourceReferences: readonly string[];
  readonly textRanges: readonly { readonly start: number; readonly end: number }[];
  readonly conformance: KnowledgeConformance;
  readonly validationErrors: readonly KnowledgeValidationError[];
}

/** The pages of one notebook revision, read inside the file worker. */
export interface FileWorkerStoredNotebook {
  readonly pages: readonly FileWorkerStoredNotebookPage[];
  readonly pointerTexts: Readonly<Record<string, string>>;
  readonly metadata: NotebookCommitMetadata;
  readonly navigationIds: readonly string[];
  /** Present and false when selected paths violated notebook file limits or path rules. */
  readonly filesValid?: boolean | undefined;
}

/** The paths of one published revision and the work each page came from. The bytes stay in the worker. */
export interface FileWorkerNotebookPageOrigin {
  readonly path: string;
  readonly origins: WorkSources;
}

/** One page whose stored digest matches a pin, or nothing when no revision of that page does. */
export interface FileWorkerPinnedNotebookPage {
  readonly content: string | null;
  readonly origins: WorkSources | null;
}

/** One listed notebook page, parsed and hashed inside the file worker. */
export interface FileWorkerNotebookListPage {
  readonly id: string;
  readonly path: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly updatedAt: string | null;
  /** The work that the page came from. It decides who may see the page and is never shown. */
  readonly origins: WorkSources;
}

/** One derived text entry written into a temporary transport directory. */
export interface FileWorkerDerivedTextInput {
  readonly name: string;
  readonly text: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** Per-entry outcome for batched derived-text writes; capacity or deadline degrades one entry only. */
export type FileWorkerDerivedTextOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'storage_capacity_unavailable' };

export const knowledgeFiles = defineOwnerFileOperations<typeof knowledgeFileHandlers>({
  'search-knowledge-pages': false,
  'list-notebook-pages': false,
  'list-notebook-page-origins': false,
  'read-pinned-notebook-page': false,
  'read-notebook-origins': false,
  'read-notebook-pages': false,
  'parse-scope-schema': false,
  'attribute-notebook-pages': false,
  'validate-notebook-candidate': false,
  'validate-memory-candidate': false,
  'compute-suppression-impact': false,
  'remint-knowledge-package': false,
  'measure-derived-tree': (input) => input.ensure,
  'write-derived-text': true,
  'write-derived-texts': true,
  'remove-derived-tree': true,
  'install-package-files': true,
  'remove-package-files': true,
  'exec-notebook-git': (input) => input.mutating,
  'find-notebook-introducing-commits': false,
  'write-knowledge-package-format': true,
  'verify-knowledge-package-format': false,
});
