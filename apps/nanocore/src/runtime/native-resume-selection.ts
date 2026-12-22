/** Thread session continuity snapshot loaded from the Workspace database. */
export interface ThreadContinuitySnapshot {
  readonly binding: {
    readonly harnessKind: string | null;
    readonly currentRun: string | null;
  } | null;
  readonly proof: {
    readonly harnessKind: string;
    readonly turnId: string;
    readonly runId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly sessionRef: string;
    readonly nativeHandleDigest: string;
    readonly retainedStorage: ThreadRetainedStorageFact;
    readonly participantId: string;
    readonly incarnationId: string;
    readonly harnessInstanceId: string;
    readonly bindingId: string;
  } | null;
}

export interface ThreadSessionSelectionTarget {
  readonly agentId: string;
  readonly runtimeKind: string;
  readonly adapter: string;
}

export interface ThreadRetainedStorageFact {
  readonly storageRef: string;
  readonly workSlotRef: string;
  readonly attachmentGeneration: number;
}

export interface ThreadContinuityBasis {
  readonly harnessKind: string | null;
  readonly currentRun: string | null;
  readonly reportingRunId: string | null;
  readonly sourceLaunchId: string | null;
  readonly packageSnapshotId: string | null;
  readonly sessionRef: string | null;
  readonly nativeHandleDigest: string | null;
  readonly retainedStorage: ThreadRetainedStorageFact | null;
  readonly priorAgentId: string | null;
  readonly priorRuntimeKind: string | null;
}

export interface ThreadNativeResumeSource {
  readonly id: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly environmentPackageSnapshotId: string;
  readonly retainedStorage: ThreadRetainedStorageFact;
  readonly nativeHandleDigest: string;
  readonly participantId: string;
  readonly incarnationId: string;
  readonly harnessInstanceId: string;
  readonly bindingId: string;
}

export interface ThreadBindResident {
  readonly launchId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly nativeHandleDigest: string | null;
  readonly retainedStorage: ThreadRetainedStorageFact | null;
}

export type ThreadSessionPlan =
  | {
      readonly mode: 'fresh';
      readonly reason: 'no_prior_report' | 'agent_or_adapter_switch';
      readonly observedBasis: ThreadContinuityBasis;
      readonly requestedSession: null;
      readonly sourceReportRunId: string | null;
      readonly resumeSource: null;
    }
  | {
      readonly mode: 'resume';
      readonly observedBasis: ThreadContinuityBasis;
      readonly requestedSession: string;
      readonly sourceReportRunId: string;
      readonly resumeSource: ThreadNativeResumeSource;
    }
  | {
      readonly mode: 'bind';
      readonly observedBasis: ThreadContinuityBasis;
      readonly requestedSession: string;
      readonly sourceReportRunId: string;
      readonly residentLaunchId: string;
      readonly resumeSource: ThreadNativeResumeSource;
    }
  | {
      readonly mode: 'refuse';
      readonly reason:
        | 'workspace_unavailable'
        | 'missing_thread'
        | 'incomplete_binding_evidence'
        | 'missing_or_corrupt_report'
        | 'incomplete_package_evidence'
        | 'bind_resident_mismatch';
      readonly message: string;
    };

export type ExecutableThreadSessionPlan = Exclude<ThreadSessionPlan, { readonly mode: 'refuse' }>;
