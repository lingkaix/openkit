import type { TurnStartWait, WorkerEnvironmentStorageChoice } from '@openkit/app-api-schemas';
import type { WorkspaceDataSourceCatalog } from '@openkit/config-schema';
import type { AgentManifest } from '../agents/manifest.js';
import type { OpenKitConfig } from '../config/openkit-config.js';
import type { LoadedWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type {
  SteerCommand,
  SteerReport,
  SteerResult,
  SteerText,
} from '../turns/turn-steer-operations.js';
import { WAITING_TURN_LIMIT } from './scheduler-storage-ops.js';

/** Minimal immutable configuration slice needed to claim one admitted Turn's Worker source. */
export interface AdmittedTurnConfigSnapshot {
  readonly openKitConfig: OpenKitConfig;
  readonly agentManifests: AgentManifest[];
  readonly workspaceConfigs: LoadedWorkspaceConfig[];
  readonly workspaceDataSourceCatalogs: {
    workspaceId: string;
    path: string;
    catalog: WorkspaceDataSourceCatalog;
  }[];
}

/** A Turn that History has stored as queued, and that names everything needed to find the rest. */
export interface AdmittedTurn {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * What the admission of a Turn knows and History does not store. Execution keeps it with the queued
 * work, because it checks the authority of the request again before each effect.
 */
export interface TurnStart {
  /** The request that caused the Turn. The events of the Turn carry it. */
  readonly requestId: string;
  /** The model that the person chose for this Turn. Without one, the Agent setup decides. */
  readonly modelId: string | null;
  /**
   * The Worker storage that the person asked for: a new one, or exactly this one. Without it,
   * Execution decides. A choice that cannot be met ends the Turn; it is never replaced by another.
   */
  readonly storageChoice: WorkerEnvironmentStorageChoice | null;
  /** The credential of the request. A Turn does not outlive it. */
  readonly credential: { readonly kind: 'token' | 'session'; readonly id: string } | null;
  /** The server administrator token that the request used. */
  readonly serverAdminTokenId: string | null;
  /** Set for work that nobody asked for just now, and that therefore nobody could ask for again later. */
  readonly mayWaitAlways?: boolean | undefined;
  /**
   * Exact standing configuration snapshot from which this Turn's `turn_config_refs` were admitted
   * (or reconstructed on replay), so queue admission claims the same source snapshot as the pinned
   * Turn rather than racing a later live refresh.
   */
  readonly admittedConfigSnapshot?: AdmittedTurnConfigSnapshot | undefined;
}

/** Tells a person that no more work can wait now. */
export const TOO_MANY_WAIT = {
  code: 'scheduler_queue_full',
  message: `${WAITING_TURN_LIMIT} other Turns already wait for a Worker on this server. Send this again when one of them has started.`,
  status: 409,
};

/** The results of ended Turns that only this process has, because the storage did not take them yet. */
export interface WaitingResults {
  /** How many the storage can take later. */
  readonly waiting: number;
  /** The Workspaces whose database file is not the one that the storage opened. Waiting does not help. */
  readonly refusedIn: readonly string[];
}

/**
 * How Turn admission hands a Turn to the owner of Worker execution.
 *
 * Admission stores the queued Turn, its input Item and the receipt in one Workspace transaction and
 * then calls `begin`. The caller's request ends there: `begin` answers when the Turn is safely owned
 * by Execution, not when it has finished.
 *
 * Execution reads the input from History: the Item `workerInputId(turnId)`. A crash between the
 * transaction and `begin` loses `TurnStart`, so when Core starts, Execution ends each queued Turn
 * that it does not know as failed, with a reason that asks the person to send it again.
 */
export interface TurnExecution {
  /** What an Agent setup may require of the Worker backend. */
  readonly supportedFeatures: readonly string[];
  /** Whether one more Turn can wait for a Worker. `begin` decides again. */
  readonly canWait: () => boolean;
  /**
   * Runs `store`, which stores one more Turn that waits, with how many others wait here. Until it is
   * done, everybody who asks counts this Turn too.
   */
  readonly whileAdmitting: <T>(store: (othersWaiting: number) => Promise<T>) => Promise<T>;
  /**
   * Starts the Turn, or keeps it in the queue. A repeat for the same Turn changes nothing.
   *
   * A Turn that can never start is ended as failed with the reason, and `begin` still answers. While
   * the Worker of an earlier Turn holds the Thread, the Turn is ended in the same way and `begin`
   * throws that reason. Every other error means that Execution could not decide; the Turn then stays
   * queued until a person stops it or Core starts again, because a repeated request hands nothing over.
   */
  readonly begin: (turn: AdmittedTurn, start: TurnStart) => Promise<void>;
  /**
   * Stops the external work of a Turn that a person has stopped, and then ends the Turn as
   * interrupted with what is known of each effect. It answers when that end is stored.
   *
   * The Turn is `Cancelling` while an effect has no result, otherwise still `Running`. A repeat, a
   * Turn that ended by itself first, and a Turn that Execution does not know are no errors; a Turn
   * that nothing runs any more is ended here.
   */
  readonly stop: (turn: AdmittedTurn) => Promise<void>;
  /** Whether the Worker of a Turn could take an instruction now. A later `steer` checks again. */
  readonly steerability: (turn: AdmittedTurn) => Steerability;
  /** When a Turn ended whose result the storage did not take yet, or null for any other Turn. */
  readonly endedAt: (turnId: string) => string | null;
  /** Why a pending Turn waits to start on an execution Host and since when, or null when not waiting. */
  readonly startWait: (turnId: string) => TurnStartWait | null;
  /**
   * True while this Core process holds a live Turn in queue or pre-placement preparation before
   * Sandbox reservation/join, so optional live Host reads can be skipped cleanly.
   */
  readonly isPreparingBeforePlacement?: (turnId: string) => boolean;
  /**
   * Sends one instruction into a running Worker, at most once.
   *
   * It refuses with a reason before it calls `open` when the Worker cannot take the instruction now.
   * `open` has to store it. `dispatch` gives the text at the moment when a command is about to carry
   * it, or refuses; a refused instruction does not go out. Whatever becomes of it then goes to
   * `settle`: the report of the Worker, or what Core knows when it stops waiting for one. This answers
   * after that `settle`, and throws when it failed. The wait is bounded.
   *
   * A report that comes later goes to `settle` as well. The Worker takes no other instruction before
   * its report is stored or the Turn ends.
   */
  readonly steer: (turn: AdmittedTurn, message: SteerMessage) => Promise<void>;
}

/**
 * `unavailable` means that no Worker of this server runs the Turn. `busy` can pass; `unsupported`
 * cannot during this Turn.
 */
export type Steerability = 'available' | 'busy' | 'unsupported' | 'unavailable';

/** One instruction, and how its owner records it. */
export interface SteerMessage {
  readonly itemId: string;
  readonly requestId: string;
  readonly open: () => Promise<void>;
  readonly dispatch: (command: SteerCommand) => Promise<SteerText>;
  /**
   * Stores what became of it. Gives the fingerprint of the report that is stored for it, or null when
   * there is none.
   */
  readonly settle: (result: SteerResult, report: SteerReport | null) => Promise<string | null>;
}

/** Why a Worker does not take an instruction, as a person sees it. */
export const STEER_REFUSALS = {
  busy: {
    code: 'steer_busy',
    message: 'The Worker cannot take another instruction now. This one was not delivered.',
  },
  unsupported: {
    code: 'steer_unsupported',
    message: 'This Worker takes no instructions while it runs.',
  },
  unavailable: {
    code: 'steer_target_stale',
    message: 'No Worker runs this Turn any more. The instruction was not delivered.',
  },
} as const;

/** The same for a refusal of the Worker Harness, by the code in its report. */
export const steerRefusalOf = (reasonCode: unknown) =>
  STEER_REFUSALS[
    reasonCode === 'busy' || reasonCode === 'unsupported' ? reasonCode : 'unavailable'
  ];
