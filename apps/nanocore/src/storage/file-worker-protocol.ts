import type {
  ConfigDeleteInput,
  ConfigListInput,
  ConfigReadInput,
  ConfigReadTreeInput,
  ConfigSaveInput,
} from '../config/runtime-config-file-ops.js';

/**
 * Closed typed request/reply envelope for the shared off-Main file worker thread.
 *
 * File, config, hashing, directory-sync, and Knowledge-body search work run on this worker
 * so the Main event loop never executes synchronous filesystem or heavy body-scanning work.
 */
export type FileWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'write-atomic';
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly createDirs?: boolean | undefined;
      readonly dirSync?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'write-content-verified';
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly expectedDigest: string;
      readonly createDirs?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-verified';
      readonly root: string;
      readonly relativePath: string;
      readonly expectedByteLength?: number | undefined;
      readonly expectedDigest?: string | undefined;
      readonly maxBytes?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-text';
      readonly path: string;
      readonly optional?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'exists';
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly kind: 'sync-tree';
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly kind: 'ensure-workspace-kb-config';
      readonly workspaceRoot: string;
      readonly workspaceId: string;
      readonly workspaceName: string | null;
    }
  | {
      readonly id: number;
      readonly kind: 'search-knowledge-pages';
      readonly repoPath: string;
      readonly revision: string;
      readonly query: string;
    }
  | {
      readonly id: number;
      readonly kind: 'config-list';
      readonly input: ConfigListInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-read';
      readonly input: ConfigReadInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-read-tree';
      readonly input: ConfigReadTreeInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-save';
      readonly input: ConfigSaveInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-delete';
      readonly input: ConfigDeleteInput;
    }
  | {
      readonly id: number;
      readonly kind: 'append-text-durable';
      readonly parentDir: string;
      readonly dir: string;
      readonly fileName: string;
      readonly text: string;
    }
  | {
      readonly id: number;
      readonly kind: 'read-jsonl-dir';
      readonly parentDir: string;
      readonly dir: string;
      readonly filePattern: string;
    }
  | {
      readonly id: number;
      readonly kind: 'user-kb-config';
      readonly configPath: string;
      readonly memoryRoot: string;
      readonly ensure: boolean;
    };

/** One Knowledge search match projected strictly inside the file worker (no page body on Main). */
export interface FileWorkerKnowledgeSearchMatch {
  readonly id: string;
  readonly title: string;
  readonly sourceRefs: readonly string[];
}

export type FileWorkerErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'recovery_required'
  | 'io_error';

export type FileWorkerReply =
  | {
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: FileWorkerErrorCode;
      readonly message: string;
    };
