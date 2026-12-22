/** A Turn that History has stored as queued, and that names everything needed to find the rest. */
export interface AdmittedTurn {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * How Turn admission hands a Turn to the owner of Worker execution.
 *
 * Admission stores the Thread, the queued Turn, its input Items and the receipt in one Workspace
 * transaction and then calls `begin`. The caller's request ends there: `begin` answers when the Turn
 * is safely owned by Execution, not when it has finished.
 *
 * Execution reads the input from History. A crash between the transaction and `begin` leaves a
 * queued Turn, so Execution also takes over every queued Turn that it does not know when Core starts.
 */
export interface TurnExecution {
  /**
   * Starts the Turn, or keeps it in the queue. A repeat for the same Turn changes nothing.
   *
   * A Turn that can never start is ended as failed with the reason, and `begin` still answers. It
   * throws only when Execution could not decide; the Turn then stays queued for the next start.
   */
  readonly begin: (turn: AdmittedTurn) => Promise<void>;
  /**
   * Stops the external work of a Turn whose stop is already recorded in History, and ends the Turn
   * with what is known of the effect. It answers when that end is stored.
   */
  readonly stop: (turn: AdmittedTurn) => Promise<void>;
}
