import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { MCP_RESULT_TOO_LARGE_MESSAGE } from '../capability/worker-mcp-gateway.js';
import { type ActionLoginRequiredError, OperationError } from '../operation-error.js';
import type { StorageCaller } from '../storage/storage-caller.js';

/*
 * One MCP server that a running Worker can use. `worker-tools.ts` runs each call of its Tools with the
 * same checks, records and approvals; a server only says which Tools it has and what one of them does.
 */

/** A Worker, and the person on whose authority it acts at this moment. */
export interface CallingWorker {
  readonly environment: AgentEnvironmentPackage;
  readonly userId: string;
  readonly caller: StorageCaller;
}

/**
 * What a Worker does with a server: it uses a Tool, submits an Artifact, uses a credential that the
 * server needs, or learns what its person may see of the Workspace.
 */
export type ToolOperation = 'tool.use' | 'vault.use' | 'artifact.write' | 'workspace.read';

/** Who uses a server now, and until when. */
export interface ToolUse {
  readonly reviewAction?: Extract<
    import('../operation-contract.js').OperationInvocationContext,
    { kind: 'worker' }
  >['reviewAction'];
  readonly signal: AbortSignal;
  /** Proves the current authority of the Worker, for its Tools or for the credentials of a server. */
  readonly authorize: (operation?: ToolOperation) => Promise<CallingWorker>;
  /** The person who approved the call that runs now, or null for a call of the running Worker. */
  readonly approvedBy: ActorRef | null;
  /** Whether the approved call that runs now may do so although the Turn of its Worker is over. */
  readonly turnMayBeOver: boolean;
}

export type ToolResult = Readonly<Record<string, unknown>>;

/** One call whose arguments are right. */
export interface CheckedCall {
  /** What the call answers once it succeeded, when its arguments alone tell it. */
  readonly answer?: ToolResult;
  /**
   * Set when the result is an answer from Knowledge. Its record then keeps the exact text that the Worker
   * gets, because pages can change later and nothing else proves what was delivered.
   */
  readonly answersFromKnowledge?: boolean;
  /** Has the effect. It runs at most once for a call, and only when the call may run. */
  readonly run: (callId: string) => Promise<ToolResult>;
  /**
   * Set when `run` answers a complete result of MCP, such as one with a picture, from a server whose
   * other results are facts.
   */
  readonly givesMcpResult?: boolean;
  /**
   * How the call fails when its result is too long for the Worker. Set only for a call that changes
   * nothing. The Worker of any other call learns that it took effect, or it would make the change again.
   */
  readonly tooLong?: () => OperationError;
  /**
   * What a person reads when they have to approve the call. Set only where the name of the Tool does not
   * tell what it does. It fails when the call could not run, so nobody is asked about it.
   */
  readonly approvalWords?: () => Promise<ApprovalWords>;
}

export interface ApprovalWords {
  readonly title: string;
  readonly description: string;
}

export const resultTooLong = () =>
  new OperationError('mcp-result-too-large', MCP_RESULT_TOO_LARGE_MESSAGE, 413);

/** A call failed after its effect can have happened. */
export class UnknownToolOutcomeError extends Error {
  readonly login: ActionLoginRequiredError | undefined;
  constructor(options?: ErrorOptions & { login?: ActionLoginRequiredError | undefined }) {
    super('It is not known whether this call took effect.', options);
    this.login = options?.login;
  }
}

/** A Tool that this Turn can use now. */
export interface OfferedTool {
  /** The stored definitions that this Tool comes from, when an outside server gave them. */
  readonly schemaSnapshotId: string | null;
  /** Checks what the model sent. */
  readonly check: (worker: CallingWorker, input: unknown) => CheckedCall;
}

export interface ToolDescription {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** What a Worker learns about a server before it uses it. Nothing here comes from a new contact. */
export interface ServerSummary {
  readonly transport: string;
  readonly health: string;
  /** The Tools that are known to work, before Policy. */
  readonly toolNames: readonly string[];
}

export interface ToolServer {
  readonly id: string;
  /** Changes with everything that a person who approves a call relies on. */
  readonly catalogRevision: string;
  /** A Tool of OpenKit adds to the running Turn. A server of the team works without it. */
  readonly needsRunningTurn: boolean;
  /**
   * Whether an approved call of this Tool of OpenKit runs also when its Turn is over, because it adds
   * nothing to that Turn. Without an answer, no Tool of the server does.
   */
  readonly worksAfterTurn?: (toolName: string) => boolean;
  /** Whether a result is already a complete result of MCP. Otherwise it is a set of facts. */
  readonly givesMcpResults: boolean;
  /** Why no call can run, when a Worker named a server that its Turn does not have. */
  readonly refusal?: { readonly code: string; readonly message: string } | undefined;
  /** Whether this Turn was given a Tool of this name. It does not change while the Turn runs. */
  readonly supplies: (toolName: string) => boolean;
  /** Describes the server, or answers null when this Turn cannot use it now. */
  readonly describe: (use: ToolUse) => Promise<ServerSummary | null>;
  /** The Tools that work now, before Policy. */
  readonly list: (use: ToolUse) => Promise<readonly ToolDescription[]>;
  /** Finds one supplied Tool, or answers null when it does not work now. */
  readonly find: (toolName: string, use: ToolUse) => Promise<OfferedTool | null>;
}
