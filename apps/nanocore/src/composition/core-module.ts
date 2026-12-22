import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import type { Hono } from 'hono';
import type { AuthVariables } from '../auth/middleware.js';
import type { CoreMode } from '../config/mode.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { readReleaseIdentity } from '../diagnostics/release-identity.js';
import type { OperationImplementations } from '../operation-contract.js';
import type { EntryPort } from '../operation-invocation.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';

/**
 * What the running process gives every owner module.
 *
 * It holds no database handle. A module reaches stored data only through the asynchronous functions
 * of the owner that stores it, with `dataRoot`.
 */
export interface CoreServices {
  readonly dataRoot: string;
  readonly mode: CoreMode;
  readonly bootId: string;
  readonly releaseIdentity: ReturnType<typeof readReleaseIdentity>;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly vault: VaultUnlockState;
  readonly fileAdmission: FileStorageAdmission;
  readonly readiness: () => BootReadinessSnapshot;
  /** Aborts when the process starts to shut down. */
  readonly shutdown: AbortSignal;
  /**
   * Runs any composed operation with full admission. It is available after composition; call it from
   * a handler, a route or a background job, never while a module is created.
   */
  readonly invoke: EntryPort;
}

/** The HTTP application that receives the routes. Authentication already runs before them. */
export type CoreApp = Hono<{ Variables: AuthVariables }>;

/**
 * One owner's share of the running process.
 *
 * `composition/modules.ts` creates the modules in dependency order. A module that offers a live
 * object to another one, such as the model gateway, returns it as an extra member, and the later
 * module receives it as an argument.
 */
export interface CoreModule {
  readonly owner: string;
  /** The JSON operations that this owner implements. One operation has exactly one owner. */
  readonly operations?: Partial<OperationImplementations>;
  /** Registers the routes that are not JSON operations. */
  readonly routes?: (app: CoreApp) => void;
  /** Settles work that an earlier process left unfinished. It runs before the listeners open. */
  readonly recover?: () => Promise<void>;
  /** Starts background work after the listeners open. */
  readonly start?: () => void | Promise<void>;
  /** Stops background work and closes live objects before the storage worker closes. */
  readonly stop?: () => Promise<void>;
}
