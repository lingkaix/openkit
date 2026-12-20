import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceBlocker } from '@openkit/app-api-schemas';
import { freezeEntry } from './core-write-command.js';

/** Immutable native binding selected by the current Core recovery admission, not caller pathname text. */
export interface ControlRecoveryNativeBinding<
  TCommand extends { readonly dataRoot?: string } = { readonly dataRoot?: string },
> {
  readonly command: TCommand;
  readonly path: string;
  readonly identity: string;
  readonly sourceDataRoot: string;
  readonly assertCurrent?: () => void;
  readonly capture?: {
    readonly id: string;
    readonly origin?: 'manual' | 'automatic';
  };
}

/** Nonwaiting freeze result; the caller owns release only after successful admission. */
export type WorkspaceFreezeAdmission =
  | { readonly status: 'busy' }
  | { readonly status: 'blocked'; readonly blockers: readonly WorkspaceBlocker[] }
  | WorkspaceFrozenAdmission;

/** Exact process-local owner of one successful freeze; release invalidates its native bindings. */
export interface WorkspaceFrozenAdmission {
  readonly status: 'frozen';
  readonly release: () => void;
}

/** Exact retained target admission or source capture that caused this process-local boot exclusion. */
export type WorkspaceRecoveryFreezeOrigin =
  | {
      readonly admissionId: string;
      readonly revision: number;
      readonly candidateRef: string;
    }
  | { readonly captureId: string }
  | { readonly deletionRequestId: string; readonly revision: number };

/** Source recovery binds only canonical bytes; target recovery also binds its owned candidate. */
interface CaptureClosure {
  // Acquisition owns the mutation fence. Only a successful inspection grants a freeze token.
  owner: 'acquiring' | WorkspaceFrozenAdmission | null;
  preparing?: true;
  origin?: WorkspaceRecoveryFreezeOrigin;
  recovery?: ReadonlyMap<object, ControlRecoveryNativeBinding>;
}

/** Process-local mutation admission state for one Workspace. */
export interface WorkspaceMutationGateState {
  admitted: number;
  closed: boolean;
  captureClosed: CaptureClosure | null;
  waiters: Set<() => void>;
}

/** Registered canonical publishers that can write after ordinary handler admission. */
export const WORKSPACE_MUTATION_LATE_PUBLISHERS = ['worker-turn-closeout'] as const;

/** Registered canonical publisher that must name late mutation admission. */
export type WorkspaceMutationLatePublisher = (typeof WORKSPACE_MUTATION_LATE_PUBLISHERS)[number];

/** A live lease on the existing gate, never a command/retry authorization or serialized marker. */
export interface WorkspaceMutationLease {
  readonly owner: WorkspaceMutationScope;
  readonly workspaceId: string;
  readonly release: () => void;
}

/** Ordinary Workspace mutation and exclusive lifecycle gates of one logical scope. */
export interface WorkspaceMutationScope {
  readonly gates: Map<string, WorkspaceMutationGateState>;
  readonly deletionTails: Map<string, Promise<void>>;
}

/** Both freeze entry paths preserve the original closed, typed inspection failure. */
type InspectBlockers = () => readonly WorkspaceBlocker[] | Promise<readonly WorkspaceBlocker[]>;

async function freezeBlockers(readBlockers: InspectBlockers): Promise<readonly WorkspaceBlocker[]> {
  try {
    return await readBlockers();
  } catch {
    return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
  }
}

/** Process-local mutation admission map shared across clients for the same canonical data root. */
const workspaceMutationOwners = new Map<string, WorkspaceMutationScope>();

export interface WorkspaceMutationAdmissionOptions {
  readonly onFreezeRelease?: (owner: WorkspaceFrozenAdmission) => void;
}

/** Process-local Workspace mutation admission, freeze ownership, recovery bindings, and deletion tails. */
export class WorkspaceMutationAdmission {
  readonly #onFreezeRelease: ((owner: WorkspaceFrozenAdmission) => void) | undefined;

  constructor(options: WorkspaceMutationAdmissionOptions = {}) {
    this.#onFreezeRelease = options.onFreezeRelease;
  }

  /** Returns the actual logical scope gates; physical host disposal never releases them. */
  public scopeFor(dataRoot: string): WorkspaceMutationScope {
    const root = resolve(dataRoot);
    let owner = workspaceMutationOwners.get(root);
    if (!owner) {
      owner = { gates: new Map(), deletionTails: new Map() };
      workspaceMutationOwners.set(root, owner);
    }
    return owner;
  }

  public gateFor(owner: WorkspaceMutationScope, workspaceId: string): WorkspaceMutationGateState {
    let state = owner.gates.get(workspaceId);
    if (!state) {
      state = { admitted: 0, closed: false, captureClosed: null, waiters: new Set() };
      owner.gates.set(workspaceId, state);
    }
    return state;
  }

  /** Close the gate before awaiting the authoritative inspection. */
  public async tryFreezeWorkspace(
    dataRoot: string,
    workspaceId: string,
    readBlockers: InspectBlockers
  ): Promise<WorkspaceFreezeAdmission> {
    const owner = this.scopeFor(dataRoot);
    const state = this.gateFor(owner, workspaceId);
    if (this.isScopeClosed(owner, workspaceId) || state.admitted !== 0) return { status: 'busy' };
    const closure: CaptureClosure = { owner: 'acquiring' };
    state.captureClosed = closure;
    const blockers = await freezeBlockers(readBlockers);
    if (
      blockers.length ||
      state.captureClosed !== closure ||
      state.closed ||
      state.admitted !== 0
    ) {
      if (state.captureClosed === closure) state.captureClosed = null;
      return blockers.length ? { status: 'blocked', blockers } : { status: 'busy' };
    }
    return this.#ownFreeze(owner, workspaceId, state, closure);
  }

  /** Stops new ordinary calls while original bounded calls/cleanup settle, then takes the same cut. */
  public async tryFreezeWorkspaceAfterDrain(
    dataRoot: string,
    workspaceId: string,
    prepare: () => Promise<readonly WorkspaceBlocker[] | undefined>,
    readBlockers: InspectBlockers,
    beforeDrain?: InspectBlockers
  ): Promise<WorkspaceFreezeAdmission> {
    const owner = this.scopeFor(dataRoot);
    const state = this.gateFor(owner, workspaceId);
    if (this.isScopeClosed(owner, workspaceId)) return { status: 'busy' };
    const closure: CaptureClosure = { owner: 'acquiring', preparing: true };
    state.captureClosed = closure;
    const drain = async () => {
      while (state.admitted !== 0) await new Promise<void>((resolve) => state.waiters.add(resolve));
    };
    try {
      // Refuse active work before waiting for its publisher, with new publishers already fenced.
      let preparationBlockers =
        state.admitted && beforeDrain ? await freezeBlockers(beforeDrain) : undefined;
      if (!preparationBlockers?.length) {
        await drain();
        preparationBlockers = await prepare();
      }
      if (preparationBlockers?.length) {
        if (state.captureClosed === closure) state.captureClosed = null;
        return { status: 'blocked', blockers: preparationBlockers };
      }
      await drain();
    } catch {
      // Unknown physical stop must not reopen admission. All original prepare calls are joined.
      delete closure.preparing;
      closure.owner = null;
      return {
        status: 'blocked',
        blockers: [{ kind: 'unavailable', reason: 'unavailable', actions: [] }],
      };
    }
    if (state.captureClosed !== closure || state.closed) {
      if (state.captureClosed === closure) state.captureClosed = null;
      return { status: 'busy' };
    }
    delete closure.preparing;
    const blockers = await freezeBlockers(readBlockers);
    if (
      blockers.length ||
      state.captureClosed !== closure ||
      state.closed ||
      state.admitted !== 0
    ) {
      if (state.captureClosed === closure) state.captureClosed = null;
      return blockers.length ? { status: 'blocked', blockers } : { status: 'busy' };
    }
    return this.#ownFreeze(owner, workspaceId, state, closure);
  }

  /** Rejoins only the retained origin of an ownerless recovery exclusion, without opening it. */
  public async tryResumeWorkspaceRecovery(
    dataRoot: string,
    workspaceId: string,
    origin: WorkspaceRecoveryFreezeOrigin,
    readBlockers: InspectBlockers
  ): Promise<WorkspaceFreezeAdmission> {
    origin = freezeEntry(origin);
    const owner = this.scopeFor(dataRoot);
    const state = owner.gates.get(workspaceId);
    const closure = state?.captureClosed;
    if (
      !state ||
      state.closed ||
      state.admitted !== 0 ||
      !closure ||
      closure.owner !== null ||
      !isDeepStrictEqual(closure.origin, origin)
    )
      return { status: 'busy' };
    const blockers = await freezeBlockers(readBlockers);
    if (blockers.length !== 0) return { status: 'blocked', blockers };
    if (
      state.captureClosed !== closure ||
      state.closed ||
      state.admitted !== 0 ||
      closure.owner !== null ||
      !isDeepStrictEqual(closure.origin, origin)
    )
      return { status: 'busy' };
    return this.#ownFreeze(owner, workspaceId, state, closure);
  }

  /** Transfers only the same live deletion closure to its exact newly retained target admission. */
  public transferWorkspaceDeletionRecovery(
    dataRoot: string,
    workspaceId: string,
    owner: WorkspaceFrozenAdmission,
    deletion: { readonly deletionRequestId: string; readonly revision: number },
    target: {
      readonly admissionId: string;
      readonly revision: number;
      readonly candidateRef: string;
    }
  ): void {
    deletion = freezeEntry(deletion);
    target = freezeEntry(target);
    const gates = this.scopeFor(dataRoot).gates;
    if (
      !this.ownsWorkspaceFreeze(dataRoot, workspaceId, owner) ||
      !isDeepStrictEqual(gates.get(workspaceId)!.captureClosed!.origin, deletion)
    )
      throw new Error('Workspace deletion recovery closure changed.');
    gates.get(workspaceId)!.captureClosed!.origin = Object.freeze({ ...target });
  }

  /** Restores exclusion provenance only; this never recovers a live permission. */
  public restoreWorkspaceRecoveryClosed(
    dataRoot: string,
    workspaceId: string,
    origin: WorkspaceRecoveryFreezeOrigin
  ): void {
    origin = freezeEntry(origin);
    const state = this.gateFor(this.scopeFor(dataRoot), workspaceId);
    const current = state.captureClosed;
    // Retain the live Core closeout owner; provenance never creates a new owner.
    if (
      'admissionId' in origin &&
      current?.owner &&
      current.owner !== 'acquiring' &&
      !state.closed &&
      (!current.origin || isDeepStrictEqual(current.origin, origin))
    ) {
      current.origin = Object.freeze({ ...origin });
      return;
    }
    state.captureClosed = { owner: null, origin: Object.freeze({ ...origin }) };
  }

  /** Gives the same closure a live owner; a resumed release restores its prior exclusion. */
  #ownFreeze(
    scope: WorkspaceMutationScope,
    workspaceId: string,
    state: WorkspaceMutationGateState,
    closure: CaptureClosure
  ): WorkspaceFrozenAdmission {
    let released = false;
    const owner: WorkspaceFrozenAdmission = {
      status: 'frozen',
      release: () => {
        if (released) return;
        released = true;
        this.#onFreezeRelease?.(owner);
        if (state.captureClosed !== closure) return;
        if (closure.origin) {
          closure.owner = null;
          delete closure.recovery;
        } else this.#reopenScope(scope, workspaceId, 'capture');
      },
    };
    closure.owner = owner;
    return owner;
  }

  /** Tests this exact live freeze without creating a gate or recovering permission from a Boolean. */
  public ownsWorkspaceFreeze(
    dataRoot: string,
    workspaceId: string,
    owner: WorkspaceFrozenAdmission
  ): boolean {
    const state = this.scopeFor(dataRoot).gates.get(workspaceId);
    const current = state?.captureClosed?.owner;
    return !state?.closed && current != null && current !== 'acquiring' && current === owner;
  }

  /** A resumed owner must match its retained origin; a fresh freeze has no predecessor origin. */
  public ownsWorkspaceRecoveryOrigin(
    dataRoot: string,
    workspaceId: string,
    owner: WorkspaceFrozenAdmission,
    origin: WorkspaceRecoveryFreezeOrigin
  ): boolean {
    origin = freezeEntry(origin);
    if (!this.ownsWorkspaceFreeze(dataRoot, workspaceId, owner)) return false;
    const retained = this.scopeFor(dataRoot).gates.get(workspaceId)!.captureClosed!.origin;
    return !retained || isDeepStrictEqual(retained, origin);
  }

  /** The recovery owner installs only its exact native bindings; replacing them retires old calls. */
  public bindWorkspaceRecovery<TCommand extends { readonly dataRoot?: string }>(
    dataRoot: string,
    workspaceId: string,
    owner: WorkspaceFrozenAdmission,
    bindings:
      | {
          readonly canonical: ControlRecoveryNativeBinding<TCommand>;
          readonly candidate?: ControlRecoveryNativeBinding<TCommand>;
        }
      | {
          readonly canonical?: ControlRecoveryNativeBinding<TCommand>;
          readonly candidate: ControlRecoveryNativeBinding<TCommand>;
        },
    frozenBindings?:
      | {
          readonly canonical: ControlRecoveryNativeBinding<TCommand>;
          readonly candidate?: ControlRecoveryNativeBinding<TCommand>;
        }
      | {
          readonly canonical?: ControlRecoveryNativeBinding<TCommand>;
          readonly candidate: ControlRecoveryNativeBinding<TCommand>;
        }
  ): void {
    const facts = frozenBindings ?? freezeEntry(bindings);
    if (!this.ownsWorkspaceFreeze(dataRoot, workspaceId, owner))
      throw new Error('Workspace recovery freeze is not current.');
    const scope = this.scopeFor(dataRoot);
    // A proven staging database belongs to the original logical owner, not an independent gate.
    const installed = new Map<object, ControlRecoveryNativeBinding>();
    for (const key of ['canonical', 'candidate'] as const) {
      const binding = facts[key];
      if (!binding) continue;
      const original = Object.getOwnPropertyDescriptor(bindings, key)?.value;
      if (!original) throw new Error('Missing original recovery binding.');
      installed.set(original, binding);
      if (workspaceMutationOwners.get(resolve(binding.sourceDataRoot)) !== scope)
        throw new Error('Recovery binding must use its original native scope owner.');
      const root = resolve(binding.command.dataRoot!);
      const previous = workspaceMutationOwners.get(root);
      if (
        previous &&
        previous !== scope &&
        [...previous.gates.values()].some(
          (state) => state.admitted !== 0 || state.closed || state.captureClosed !== null
        )
      )
        throw new Error('Recovery candidate already has an active native scope owner.');
      workspaceMutationOwners.set(root, scope);
    }
    scope.gates.get(workspaceId)!.captureClosed!.recovery = installed;
  }

  /** A native exception belongs only to the current closure and exact installed binding object. */
  public isWorkspaceRecoveryBinding(
    dataRoot: string,
    workspaceId: string,
    owner: WorkspaceFrozenAdmission,
    binding: object,
    frozenBinding?: object
  ): boolean {
    if (!this.ownsWorkspaceFreeze(dataRoot, workspaceId, owner)) return false;
    const bindings = this.scopeFor(dataRoot).gates.get(workspaceId)!.captureClosed!.recovery;
    const facts = frozenBinding ?? freezeEntry(binding);
    const installed = bindings?.get(binding);
    return installed !== undefined && isDeepStrictEqual(facts, installed);
  }

  /** Counts ordinary admission or existing settlement; pure in-memory scope gate (advisory lifecycle read lives in server-owner-bindings.ts). */
  public enterWorkspaceMutation(
    dataRoot: string,
    workspaceId: string,
    exclusion: 'ordinary' | 'capture' = 'ordinary'
  ): (() => void) | null {
    return this.enterScope(this.scopeFor(dataRoot), workspaceId, exclusion);
  }

  public enterScope(
    owner: WorkspaceMutationScope,
    workspaceId: string,
    exclusion: 'ordinary' | 'capture'
  ): (() => void) | null {
    const state = this.gateFor(owner, workspaceId);
    if (this.isScopeClosed(owner, workspaceId, exclusion)) {
      return null;
    }
    state.admitted += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      state.admitted -= 1;
      if (state.admitted === 0) {
        for (const resolve of state.waiters) {
          resolve();
        }
        state.waiters.clear();
      }
    };
  }

  /** Admits one registered late publisher through the same Workspace gate. */
  public enterWorkspaceLatePublisher(
    dataRoot: string,
    workspaceId: string,
    publisher: WorkspaceMutationLatePublisher
  ): (() => void) | null {
    if (!WORKSPACE_MUTATION_LATE_PUBLISHERS.includes(publisher)) {
      throw new Error(`Unknown Workspace late publisher: ${publisher}.`);
    }
    const owner = this.scopeFor(dataRoot);
    const state = owner.gates.get(workspaceId);
    // Existing closeout may settle during preparation, never through the actual cut or deletion.
    return this.enterScope(
      owner,
      workspaceId,
      publisher === 'worker-turn-closeout' && state?.captureClosed?.preparing && !state.closed
        ? 'capture'
        : 'ordinary'
    );
  }

  /** Closes one Workspace gate and waits for previously admitted mutations to leave. */
  public async closeWorkspaceMutations(dataRoot: string, workspaceId: string): Promise<void> {
    const state = this.gateFor(this.scopeFor(dataRoot), workspaceId);
    state.closed = true;
    if (state.admitted === 0) {
      return;
    }
    await new Promise<void>((resolve) => state.waiters.add(resolve));
  }

  /** Releases only the selected owner closure; capture release cannot reopen a concurrent deletion. */
  public reopenWorkspaceMutations(
    dataRoot: string,
    workspaceId: string,
    closure: 'ordinary' | 'capture' = 'ordinary'
  ): void {
    this.#reopenScope(this.scopeFor(dataRoot), workspaceId, closure);
  }

  #reopenScope(
    owner: WorkspaceMutationScope,
    workspaceId: string,
    closure: 'ordinary' | 'capture'
  ): void {
    const state = this.gateFor(owner, workspaceId);
    if (state.admitted !== 0) {
      throw new Error('Workspace mutation gate cannot reopen while mutations remain admitted.');
    }
    if (closure === 'capture') state.captureClosed = null;
    else state.closed = false;
  }

  /** Restores an owned closure without clearing a different lifecycle owner's exclusion. */
  public restoreWorkspaceMutationsClosed(
    dataRoot: string,
    workspaceId: string,
    closure: 'ordinary' | 'capture' = 'ordinary'
  ): void {
    const state = this.gateFor(this.scopeFor(dataRoot), workspaceId);
    if (closure === 'capture') state.captureClosed = { owner: null };
    else state.closed = true;
  }

  /** Tests ordinary exclusion or the capture-only exclusion; pure in-memory scope gate (advisory lifecycle read lives in server-owner-bindings.ts). */
  public isWorkspaceMutationClosed(
    dataRoot: string,
    workspaceId: string,
    exclusion: 'ordinary' | 'capture' = 'ordinary'
  ): boolean {
    return this.isScopeClosed(this.scopeFor(dataRoot), workspaceId, exclusion);
  }

  public isScopeClosed(
    owner: WorkspaceMutationScope,
    workspaceId: string,
    exclusion: 'ordinary' | 'capture' = 'ordinary'
  ): boolean {
    const state = this.gateFor(owner, workspaceId);
    return (
      (state.captureClosed !== null &&
        (exclusion === 'ordinary' || !state.captureClosed.preparing)) ||
      (exclusion === 'ordinary' && state.closed)
    );
  }

  /** Mutation retries include acquisition. App reads join only a granted capture. */
  public isWorkspaceCaptureActive(
    dataRoot: string,
    workspaceId: string,
    purpose: 'mutation' | 'capture-read' = 'mutation'
  ): boolean {
    const state = this.scopeFor(dataRoot).gates.get(workspaceId);
    const owner = state?.captureClosed?.owner;
    return !state?.closed && owner != null && (purpose === 'mutation' || owner !== 'acquiring');
  }

  /**
   * Hides lifecycle closures, including a restored deletion's exact recovery fence.
   * Other capture fences keep authorized reads visible; mutations use `isWorkspaceMutationClosed`.
   */
  public isWorkspaceLifecycleClosed(dataRoot: string, workspaceId: string): boolean {
    const state = this.scopeFor(dataRoot).gates.get(workspaceId);
    return (
      state?.closed === true ||
      (state?.captureClosed?.origin !== undefined &&
        'deletionRequestId' in state.captureClosed.origin)
    );
  }

  /** Serializes deletion-request admission for one Workspace. */
  public async runWorkspaceDeletionExclusive<T>(
    dataRoot: string,
    workspaceId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const tails = this.scopeFor(dataRoot).deletionTails;
    const preceding = tails.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = preceding.then(() => current);
    tails.set(workspaceId, tail);
    await preceding;
    try {
      return await operation();
    } finally {
      release();
      if (tails.get(workspaceId) === tail) {
        tails.delete(workspaceId);
      }
    }
  }
}
