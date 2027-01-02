import type {
  BootReadinessSnapshot,
  JsonOperationId,
  OperationId,
  ReleaseBuildIdentity,
} from '@openkit/app-api-schemas';
import type { Hono, MiddlewareHandler } from 'hono';
import type { AuthVariables } from '../auth/middleware.js';
import type { SignInLimiter } from '../auth/sign-in-limiter.js';
import type { CoreListenerSnapshot } from '../bootstrap/listeners.js';
import type { ListenerTlsRenewalOutcome } from '../config/config-spine-contract.js';
import type { CoreMode } from '../config/mode.js';
import type { createRuntimeConfigManager, RuntimeConfigManager } from '../config/runtime-config.js';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
import type { SearchSource } from '../entry/app-search.js';
import type { AttentionSource } from '../entry/attention.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import type {
  CommandIntentCheck,
  CommandIntentChecks,
} from '../history/pending-request-operations.js';
import type {
  AdmissionReaders,
  OperationAdmissionOwner,
  PublicEntry,
} from '../operation-admission.js';
import type { OperationImplementations } from '../operation-contract.js';
import type { EntryPort } from '../operation-invocation.js';
import type { FileBodyHandler } from '../operation-json-routes.js';
import type { WaitingResults } from '../runtime/turn-execution.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';

/**
 * What the running process gives every owner module.
 *
 * It holds no database handle. A module reaches stored data only through the asynchronous functions
 * of the owner that stores it, with `dataRoot`.
 */
export interface CoreServices {
  readonly dataRoot: string;
  /** The identity of this deployment, which its data keeps. */
  readonly deploymentId: string;
  readonly mode: CoreMode;
  readonly bootId: string;
  readonly releaseIdentity: ReleaseBuildIdentity;
  /** Worker image fact derived from the same startup release-identity read (never re-read on Main). */
  readonly releaseWorkerImage: ReleaseWorkerImageResolution;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly vault: VaultUnlockState;
  readonly fileAdmission: FileStorageAdmission;
  /** Counts sign-ins while the process runs. Browser sign-in writes it and Identity reads it. */
  readonly signInLimiter: SignInLimiter;
  readonly readiness: () => BootReadinessSnapshot;
  /** Current live binding and TLS expiry of Core's listeners. */
  readonly listenerPosture: () => CoreListenerSnapshot;
  /** Listener-only same-path TLS renewal without modifying SQLite configuration revisions. */
  readonly renewListenerTls?: (() => Promise<ListenerTlsRenewalOutcome>) | undefined;
  /** Aborts when the process starts to shut down. */
  readonly shutdown: AbortSignal;
  /** Checks a caller for a route or a job that is not a JSON operation. */
  readonly admission: OperationAdmissionOwner;
  /**
   * Runs any composed operation with full admission. It is available after composition; call it from
   * a handler, a route or a background job, never while a module is created.
   */
  readonly invoke: EntryPort;
  /**
   * Finds which composed operations a person may call now. It is available after composition, like
   * `invoke`, which decides each call again.
   */
  readonly callable: (entry: PublicEntry) => Promise<ReadonlySet<OperationId>>;
  /** Instantaneous count of admitted mutating commands currently running in this process. */
  readonly readInFlightCommandCount: () => number;
  /** The checks that the modules supply. It is complete after composition, like `invoke`. */
  readonly commandIntentChecks: CommandIntentChecks;
  /** Optional HTTP transport override for connector reads (defaults to `globalThis.fetch`). */
  readonly connectorExchange?: ((request: Request) => Promise<Response>) | undefined;
}

/**
 * Live facts that configuration checks and readiness ask for.
 *
 * The module that holds a fact supplies it. While a fact is missing, the check that needs it reports
 * the supply as unavailable.
 */
export interface LiveFacts
  extends Partial<
    Pick<
      Parameters<typeof createRuntimeConfigManager>[0],
      'readNanoHostResidentTurnLimit' | 'readNanoHostSandboxCapacity'
    >
  > {
  /** Tells whether every configured model can answer now. */
  readonly modelsAvailable?: (() => boolean) | undefined;
  /** Optional safe explanation when no Gateway logical model can currently answer. */
  readonly modelsUnavailableReason?: (() => string | undefined) | undefined;
  /** The Turns that are over and whose result the storage did not take yet. */
  readonly waitingTurnResults?: (() => WaitingResults) | undefined;
}

/** The accounts attached when the application opens its HTTP listener. */
export interface BrowserAuth {
  readonly localUserId?: string | undefined;
  readonly betterAuth?: import('../auth/middleware.js').BetterAuthServer | undefined;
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
  /** Reads of this owner that admission needs. One reader has exactly one owner. */
  readonly readers?: AdmissionReaders;
  /** Facts of this owner that configuration checks and readiness need. */
  readonly facts?: LiveFacts;
  /** Checks each command of this owner that a person can be asked to approve, by its operation. */
  readonly commandIntentChecks?: Readonly<Record<string, CommandIntentCheck>>;
  /** Reads what waits for a person in the records of this owner. */
  readonly attention?: AttentionSource;
  /** Finds what a person looks for in the records of this owner. */
  readonly search?: SearchSource;
  /** Handles the operations whose request body is a stream of files. */
  readonly fileBodies?: Partial<Record<JsonOperationId, FileBodyHandler>>;
  /**
   * Registers routes that check their own credential, such as those of a Worker or a Host. No person
   * is authenticated before them; a route that a browser may call uses `browserOrigin` itself.
   */
  readonly selfAuthenticatedRoutes?: (app: CoreApp, browserOrigin: MiddlewareHandler) => void;
  /** Registers non-operation routes after the shared HTTP authentication middleware. */
  readonly routes?: (app: CoreApp, auth: BrowserAuth) => void;
  /** Settles work that an earlier process left unfinished. It runs before the listeners open. */
  readonly recover?: () => Promise<void>;
  /** Starts background work after the listeners open. */
  readonly start?: () => void | Promise<void>;
  /** Stops background work and closes live objects before the storage worker closes. */
  readonly stop?: () => Promise<void>;
}
