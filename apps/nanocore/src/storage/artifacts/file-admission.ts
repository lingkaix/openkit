import { statfsSync, statSync } from 'node:fs';
import { stat, statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { MAX_ARTIFACT_FILE_BYTES } from '@openkit/protocol';

/** A bounded, non-content-bearing refusal from the file admission owner. */
export class FileAdmissionError extends Error {
  /** Creates a refusal without including source paths, names, or file content. */
  constructor(
    readonly code: 'file_too_large' | 'storage_capacity_unavailable' | 'invalid_file_size',
    options?: ErrorOptions
  ) {
    super(
      code === 'file_too_large'
        ? 'The file admission byte limit was exceeded.'
        : code === 'invalid_file_size'
          ? 'The file byte length is invalid.'
          : 'Storage capacity is unavailable.',
      options
    );
    this.name = 'FileAdmissionError';
  }
}

/** Counts actual chunks across one submission; Worker captures use one counter per file. */
export class FileByteAdmission {
  private acceptedBytes = 0;

  /** Actual accepted bytes, independent of media type and raw model output. */
  get byteLength(): number {
    return this.acceptedBytes;
  }

  /** Refuses the entire next chunk before it can be written beyond the bound. */
  consume(byteLength: number): void {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new FileAdmissionError('invalid_file_size');
    }
    if (byteLength > MAX_ARTIFACT_FILE_BYTES - this.acceptedBytes) {
      throw new FileAdmissionError('file_too_large');
    }
    this.acceptedBytes += byteLength;
  }
}

/** All worst-case writes that compete for the same filesystem's free space. */
export interface FileWriteCapacity {
  readonly stagingBytes: bigint;
  readonly extractionBytes: bigint;
  readonly derivativeBytes: bigint;
  readonly publicationBytes: bigint;
}

/** Request-owned capacity, retained until publication or proved staging cleanup. */
export interface FileStorageReservation {
  /** Rechecks capacity before publication while preserving this request's reservation. */
  assertAvailable(): void;
  /** Async non-blocking capacity recheck before publication while preserving this request's reservation. */
  assertAvailableAsync(): Promise<void>;
  /** Verifies that an actual receiving path or open descriptor belongs to the admitted device. */
  assertReceivingDevice?(path: string, openedDevice?: bigint): Promise<void>;
  /** Converts completed writes into occupied disk, so their bytes are not reserved twice. */
  recordWritten(byteLength: number): void;
  /** Releases once after publication or successful cleanup; repeated calls are harmless. */
  release(): void;
  /** Releases unused forecast capacity after a bounded capture establishes the actual future writes. Never increases the reservation. */
  reduceTo(remainingBytes: bigint): void;
  /** Carves a synchronous sub-claim from this already-admitted reservation without synchronous Main probes. */
  consumePrepared?(byteLength: number): FileStorageReservation;
}

type CapacitySourceReader = () => bigint | Promise<bigint>;

/** One live root policy binding visible synchronously in memory from construction or binding time. */
interface LiveRootBinding {
  readonly id: symbol;
  readonly root: string;
  readonly reserveBytes: () => bigint;
  retired: boolean;
  adoptedByOwner: boolean;
  readonly owners: Set<symbol>;
}

/** Outstanding forecasts, monotonic grant totals, and policies joined by actual use on one device. */
interface FileCapacityPool {
  reservedBytes: bigint;
  /** Monotonic sum of all granted bytes on this pool; bounds competing grants across async samples. */
  totalGrantedBytes: bigint;
  readonly usedPolicies: Set<WeakRef<LiveRootBinding>>;
}

/** Per-source registry: one process-wide real filesystem source, plus isolated injected fixture sources. */
interface CapacitySourceState {
  readonly pools: Map<bigint, FileCapacityPool>;
  readonly bindings: Set<WeakRef<LiveRootBinding>>;
}

const realSource: CapacitySourceState = {
  pools: new Map(),
  bindings: new Set(),
};

// Injected capacity sources are independent fixtures; derived paths retain the same source.
const injectedSources = new WeakMap<CapacitySourceReader, CapacitySourceState>();

const DERIVED_ORIGIN_TOKEN = Symbol('FileStorageAdmission.derivedOrigin');

function sourceStateFor(availableBytes?: CapacitySourceReader): CapacitySourceState {
  if (!availableBytes) return realSource;
  let state = injectedSources.get(availableBytes);
  if (!state) {
    state = { pools: new Map(), bindings: new Set() };
    injectedSources.set(availableBytes, state);
  }
  return state;
}

function poolForDevice(source: CapacitySourceState, device: bigint): FileCapacityPool {
  let pool = source.pools.get(device);
  if (!pool) {
    pool = {
      reservedBytes: 0n,
      totalGrantedBytes: 0n,
      usedPolicies: new Set(),
    };
    source.pools.set(device, pool);
  }
  return pool;
}

function registerLiveBinding(
  source: CapacitySourceState,
  root: string,
  reserveBytes: () => bigint
): LiveRootBinding {
  const binding: LiveRootBinding = {
    id: Symbol('FileStorageAdmission.binding'),
    root: resolve(root),
    reserveBytes,
    retired: false,
    adoptedByOwner: false,
    owners: new Set(),
  };
  source.bindings.add(new WeakRef(binding));
  return binding;
}

function recordUsedPolicy(pool: FileCapacityPool, binding: LiveRootBinding | undefined): void {
  if (!binding || binding.retired) return;
  for (const ref of pool.usedPolicies) {
    const existing = ref.deref();
    if (!existing || existing.retired) {
      pool.usedPolicies.delete(ref);
      continue;
    }
    if (existing === binding) return;
  }
  pool.usedPolicies.add(new WeakRef(binding));
}

function readPolicyValue(readPolicy: () => bigint): bigint {
  const policy = readPolicy();
  if (typeof policy !== 'bigint' || policy < 0n) {
    throw new FileAdmissionError('storage_capacity_unavailable');
  }
  return policy;
}

function validateAndSumWrites(writes: FileWriteCapacity): bigint {
  const sizes = [
    writes.stagingBytes,
    writes.extractionBytes,
    writes.derivativeBytes,
    writes.publicationBytes,
  ];
  if (sizes.some((size) => typeof size !== 'bigint' || size < 0n)) {
    throw new FileAdmissionError('invalid_file_size');
  }
  return sizes.reduce((sum, size) => sum + size, 0n);
}

function isEnoent(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    'code' in error! &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/** Resolves the nearest existing ancestor synchronously, walking up only on ENOENT. */
function capacityPath(path: string, walkUp = true, outDev?: { dev: bigint }): string {
  let current = resolve(path);
  for (;;) {
    try {
      const info = statSync(current);
      if (outDev) outDev.dev = BigInt(info.dev);
      return current;
    } catch (error) {
      if (!walkUp || !isEnoent(error)) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

/** Resolves the nearest existing ancestor and its device off-loop, walking up only on ENOENT. */
async function resolveCapacityTargetAsync(
  path: string
): Promise<{ readonly path: string; readonly dev: bigint }> {
  let current = resolve(path);
  for (;;) {
    try {
      const info = await stat(current, { bigint: true });
      return { path: current, dev: info.dev };
    } catch (error) {
      if (!isEnoent(error)) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

function freeBytesFromStatfs(state: { readonly bavail: bigint; readonly bsize: bigint }): bigint {
  if (
    typeof state.bsize !== 'bigint' ||
    typeof state.bavail !== 'bigint' ||
    state.bsize <= 0n ||
    state.bavail < 0n
  ) {
    throw new FileAdmissionError('storage_capacity_unavailable');
  }
  return state.bavail * state.bsize;
}

/** Classifies other live roots synchronously without walking up on missing bound roots. */
function classifySiblingBindingsSync(
  source: CapacitySourceState,
  selfBinding: LiveRootBinding | undefined
): Map<symbol, bigint> {
  const observed = new Map<symbol, bigint>();
  for (const ref of source.bindings) {
    const binding = ref.deref();
    if (!binding || binding.retired) {
      source.bindings.delete(ref);
      continue;
    }
    if (binding === selfBinding) continue;
    try {
      const observedDev = { dev: 0n };
      capacityPath(binding.root, false, observedDev);
      observed.set(binding.id, observedDev.dev);
    } catch {
      // Missing or unreadable bound roots provide no exclusion; keep conservatively.
    }
  }
  return observed;
}

/** Classifies other live roots off-loop without walking up on missing bound roots. */
async function classifySiblingBindingsAsync(
  source: CapacitySourceState,
  selfBinding: LiveRootBinding | undefined
): Promise<Map<symbol, bigint>> {
  const candidates: LiveRootBinding[] = [];
  for (const ref of source.bindings) {
    const binding = ref.deref();
    if (!binding || binding.retired) {
      source.bindings.delete(ref);
      continue;
    }
    if (binding === selfBinding) continue;
    candidates.push(binding);
  }
  const observed = new Map<symbol, bigint>();
  if (candidates.length === 0) return observed;
  await Promise.all(
    candidates.map(async (binding) => {
      try {
        const info = await stat(binding.root, { bigint: true });
        observed.set(binding.id, info.dev);
      } catch {
        // Missing or unreadable bound roots provide no exclusion; keep conservatively.
      }
    })
  );
  return observed;
}

/**
 * Computes the applicable reserve margin synchronously in the deciding turn.
 * Excludes a live binding only on positive evidence it is for another device and has not joined this device by actual use.
 */
function computeApplicableReserve(
  source: CapacitySourceState,
  pool: FileCapacityPool,
  device: bigint,
  priority: 'ordinary' | 'control',
  requestingPolicy: () => bigint,
  observedBindingDevices: ReadonlyMap<symbol, bigint>
): bigint {
  if (priority === 'control') return 0n;
  let reserve = readPolicyValue(requestingPolicy);
  const usedOnDevice = new Set<LiveRootBinding>();
  for (const ref of pool.usedPolicies) {
    const binding = ref.deref();
    if (!binding || binding.retired) {
      pool.usedPolicies.delete(ref);
      continue;
    }
    usedOnDevice.add(binding);
    const policy = readPolicyValue(binding.reserveBytes);
    if (policy > reserve) reserve = policy;
  }
  for (const ref of source.bindings) {
    const binding = ref.deref();
    if (!binding || binding.retired) {
      source.bindings.delete(ref);
      continue;
    }
    if (usedOnDevice.has(binding)) continue;
    const observedDev = observedBindingDevices.get(binding.id);
    if (observedDev !== undefined && observedDev !== device) {
      continue;
    }
    const policy = readPolicyValue(binding.reserveBytes);
    if (policy > reserve) reserve = policy;
  }
  return reserve;
}

interface ReservedDeviceClaim {
  readonly dev: bigint;
  readonly pool: FileCapacityPool;
  readonly paths: readonly string[];
  remainingBytes: bigint;
}

/** Serializes capacity admission in the single writable Data Root process. Files already on disk, including abandoned staging after restart, reduce available bytes. Completed writes reduce outstanding reservations only after the filesystem has accepted their bytes. */
export class FileStorageAdmission {
  private readonly root: string;
  readonly #reserveBytes: () => bigint;
  readonly #availableBytes: CapacitySourceReader | undefined;
  readonly #source: CapacitySourceState;
  readonly #derived: boolean;
  #binding: LiveRootBinding | undefined;
  readonly #originBinding: LiveRootBinding | undefined;

  /** Uses the current configured reserve and current non-superuser filesystem capacity. */
  constructor(
    root: string,
    reserveBytes: () => bigint,
    availableBytes?: () => bigint | Promise<bigint>,
    ...internal: []
  ) {
    this.root = resolve(root);
    this.#reserveBytes = reserveBytes;
    this.#availableBytes = availableBytes;
    this.#source = sourceStateFor(availableBytes);
    const maybeDerived = (internal as readonly unknown[])[0];
    const derived =
      typeof maybeDerived === 'object' &&
      maybeDerived !== null &&
      DERIVED_ORIGIN_TOKEN in maybeDerived
        ? (maybeDerived as { readonly [DERIVED_ORIGIN_TOKEN]: LiveRootBinding | undefined })
        : undefined;
    this.#derived = derived !== undefined;
    if (derived) {
      this.#binding = undefined;
      this.#originBinding = derived[DERIVED_ORIGIN_TOKEN];
    } else {
      this.#binding = registerLiveBinding(this.#source, this.root, this.#reserveBytes);
      this.#originBinding = this.#binding;
    }
  }

  /** Keeps the same policy and injected capacity source while selecting the destination filesystem, without adding a new root binding. */
  forPath(path: string): FileStorageAdmission {
    const origin = this.#binding && !this.#binding.retired ? this.#binding : this.#originBinding;
    return Reflect.construct(FileStorageAdmission, [
      path,
      this.#reserveBytes,
      this.#availableBytes,
      { [DERIVED_ORIGIN_TOKEN]: origin },
    ]) as FileStorageAdmission;
  }

  /**
   * Publishes this admission's policy binding synchronously in memory for the lifetime of an explicit owner (such as ControlStoreWorkerClient).
   * Returns an idempotent retire callback that retires the binding without clearing outstanding reserved bytes.
   */
  bindRoot(boundRoot?: string): () => void {
    const targetRoot = resolve(boundRoot ?? this.root);
    const ownerToken = Symbol('FileStorageAdmission.owner');
    let binding: LiveRootBinding;
    if (
      !this.#derived &&
      this.#binding &&
      !this.#binding.retired &&
      this.#binding.root === targetRoot
    ) {
      binding = this.#binding;
    } else {
      // Derived paths bind against their own target path (or boundRoot if equal).
      const bindingRoot = this.#derived ? this.root : targetRoot;
      binding = registerLiveBinding(this.#source, bindingRoot, this.#reserveBytes);
      if (!this.#binding || this.#binding.retired) {
        this.#binding = binding;
      }
    }
    binding.adoptedByOwner = true;
    binding.owners.add(ownerToken);
    let retired = false;
    return () => {
      if (retired) return;
      retired = true;
      binding.owners.delete(ownerToken);
      if (binding.owners.size === 0 && binding.adoptedByOwner) {
        binding.retired = true;
        for (const ref of this.#source.bindings) {
          const deref = ref.deref();
          if (!deref || deref === binding || deref.retired) {
            this.#source.bindings.delete(ref);
          }
        }
      }
    };
  }

  #activePolicyBinding(): LiveRootBinding | undefined {
    if (this.#binding && !this.#binding.retired) return this.#binding;
    if (this.#originBinding && !this.#originBinding.retired) return this.#originBinding;
    return undefined;
  }

  /** Resolves the synchronous target device and pool for legacy synchronous callers during migration. */
  private pool(): { readonly dev: bigint; readonly pool: FileCapacityPool } {
    const device = statSync(capacityPath(this.root), { bigint: true }).dev;
    return { dev: device, pool: poolForDevice(this.#source, device) };
  }

  /** Reserves all write domains synchronously, sharing the exact same policy and arithmetic as async admission. */
  reserve(
    writes: FileWriteCapacity,
    priority: 'ordinary' | 'control' = 'ordinary'
  ): FileStorageReservation {
    const bytes = validateAndSumWrites(writes);
    let resolved: { readonly dev: bigint; readonly pool: FileCapacityPool };
    try {
      resolved = this.pool();
      this.assertCapacity(resolved.pool, bytes, priority, resolved.dev);
      resolved.pool.reservedBytes += bytes;
      resolved.pool.totalGrantedBytes += bytes;
      recordUsedPolicy(resolved.pool, this.#activePolicyBinding());
    } catch (cause) {
      if (cause instanceof FileAdmissionError) throw cause;
      throw new FileAdmissionError('storage_capacity_unavailable', { cause });
    }
    return this.#buildReservation(
      { dev: resolved.dev, pool: resolved.pool, paths: [this.root], remainingBytes: bytes },
      priority
    );
  }

  /** Reserves all write domains asynchronously off the Main control loop. */
  async reserveAsync(
    writes: FileWriteCapacity,
    priorityOrOptions:
      | 'ordinary'
      | 'control'
      | {
          readonly priority?: 'ordinary' | 'control';
          readonly sameDevice?: boolean;
          readonly signal?: AbortSignal;
        } = 'ordinary'
  ): Promise<FileStorageReservation> {
    const options =
      typeof priorityOrOptions === 'string' ? { priority: priorityOrOptions } : priorityOrOptions;
    return this.reserveTargetsAsync([{ path: this.root, writes }], options);
  }

  /** Reserves capacity across one or more target destinations on one device asynchronously; use reserveBatchAsync for atomic multi-device admission. */
  async reserveTargetsAsync(
    targets: readonly { readonly path: string; readonly writes: FileWriteCapacity }[],
    options: {
      readonly priority?: 'ordinary' | 'control';
      readonly sameDevice?: boolean;
      readonly signal?: AbortSignal;
    } = {}
  ): Promise<FileStorageReservation> {
    const [reservation] = await this.reserveBatchAsync(
      [
        {
          targets,
          ...(options.sameDevice !== undefined ? { sameDevice: options.sameDevice } : {}),
        },
      ],
      {
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }
    );
    return reservation!;
  }

  /**
   * Reserves one or more single-device target-sets atomically in one synchronous Main turn after all off-loop device and free-space observations complete.
   * Each entry binds to one device so recordWritten/reduceTo/consumePrepared adjust only that device's claim; multi-device callers pass separate entries.
   * Either every group fits and every reservation is committed together, or no group is charged.
   */
  async reserveBatchAsync(
    entries: readonly {
      readonly targets: readonly { readonly path: string; readonly writes: FileWriteCapacity }[];
      readonly sameDevice?: boolean;
    }[],
    options: {
      readonly priority?: 'ordinary' | 'control';
      readonly signal?: AbortSignal;
    } = {}
  ): Promise<FileStorageReservation[]> {
    const priority = options.priority ?? 'ordinary';
    const signal = options.signal;
    if (entries.length === 0) {
      throw new FileAdmissionError('invalid_file_size');
    }
    const validatedEntries = entries.map((entry) => {
      if (entry.targets.length === 0) {
        throw new FileAdmissionError('invalid_file_size');
      }
      return {
        targets: entry.targets.map((target) => ({
          path: resolve(target.path),
          bytes: validateAndSumWrites(target.writes),
        })),
      };
    });
    signal?.throwIfAborted();
    try {
      let pinnedDevs: Map<string, bigint> | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        signal?.throwIfAborted();
        // 1. Resolve all target paths to existing ancestors and devices off-loop. Each adjustable entry must resolve to one device.
        const resolvedByEntry = await Promise.all(
          validatedEntries.map(async (entry) => {
            const resolvedTargets = await Promise.all(
              entry.targets.map(async (target) => {
                const resolved = await resolveCapacityTargetAsync(target.path);
                if (pinnedDevs) {
                  const pinned = pinnedDevs.get(target.path);
                  if (pinned !== undefined && pinned !== resolved.dev) {
                    throw new FileAdmissionError('storage_capacity_unavailable');
                  }
                }
                return { ...target, existingPath: resolved.path, dev: resolved.dev };
              })
            );
            const firstDev = resolvedTargets[0]!.dev;
            if (resolvedTargets.some((t) => t.dev !== firstDev)) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
            return resolvedTargets;
          })
        );
        if (!pinnedDevs) {
          pinnedDevs = new Map();
          for (const entryTargets of resolvedByEntry) {
            for (const target of entryTargets) {
              pinnedDevs.set(target.path, target.dev);
            }
          }
        }
        // 2. Group forecasts by actual device across the entire batch.
        const groups = new Map<
          bigint,
          {
            readonly dev: bigint;
            readonly pool: FileCapacityPool;
            readonly samplePath: string;
            readonly targetPaths: Set<string>;
            requestedBytes: bigint;
            startReserved: bigint;
            startGranted: bigint;
            available: bigint;
          }
        >();
        for (const entryTargets of resolvedByEntry) {
          for (const target of entryTargets) {
            let group = groups.get(target.dev);
            if (!group) {
              group = {
                dev: target.dev,
                pool: poolForDevice(this.#source, target.dev),
                samplePath: target.existingPath,
                targetPaths: new Set(),
                requestedBytes: 0n,
                startReserved: 0n,
                startGranted: 0n,
                available: 0n,
              };
              groups.set(target.dev, group);
            }
            group.targetPaths.add(target.path);
            group.requestedBytes += target.bytes;
          }
        }
        const groupList = [...groups.values()];
        // 3. Classify sibling live bindings off-loop (ordinary work only).
        const observedSiblings =
          priority === 'ordinary'
            ? await classifySiblingBindingsAsync(this.#source, this.#activePolicyBinding())
            : new Map<symbol, bigint>();
        // 4. Snapshot (O0, G0) right before starting statfs, sample free space, and re-verify devices.
        await Promise.all(
          groupList.map(async (group) => {
            group.startReserved = group.pool.reservedBytes;
            group.startGranted = group.pool.totalGrantedBytes;
            group.available = await this.#sampleAvailableAsync(group.samplePath);
            await Promise.all(
              [...group.targetPaths].map(async (targetPath) => {
                const rechecked = await resolveCapacityTargetAsync(targetPath);
                if (rechecked.dev !== group.dev) {
                  throw new FileAdmissionError('storage_capacity_unavailable');
                }
              })
            );
          })
        );
        // 5. Synchronous critical section: zero awaits between liveness, policy read, comparison, and commit.
        signal?.throwIfAborted();
        let allFit = true;
        let canResample = false;
        for (const group of groupList) {
          if (typeof group.available !== 'bigint' || group.available < 0n) {
            throw new FileAdmissionError('storage_capacity_unavailable');
          }
          const reserve = computeApplicableReserve(
            this.#source,
            group.pool,
            group.dev,
            priority,
            this.#reserveBytes,
            observedSiblings
          );
          const conservativeReserved =
            group.startReserved + (group.pool.totalGrantedBytes - group.startGranted);
          if (group.available < reserve + conservativeReserved + group.requestedBytes) {
            allFit = false;
            if (group.pool.reservedBytes < conservativeReserved) {
              canResample = true;
            }
          }
        }
        if (allFit) {
          const activeBinding = this.#activePolicyBinding();
          for (const group of groupList) {
            group.pool.reservedBytes += group.requestedBytes;
            group.pool.totalGrantedBytes += group.requestedBytes;
            recordUsedPolicy(group.pool, activeBinding);
          }
          return resolvedByEntry.map((entryTargets) => {
            const dev = entryTargets[0]!.dev;
            const paths = [...new Set(entryTargets.map((target) => target.path))];
            let bytes = 0n;
            for (const target of entryTargets) {
              bytes += target.bytes;
            }
            const claim: ReservedDeviceClaim = {
              dev,
              pool: poolForDevice(this.#source, dev),
              paths,
              remainingBytes: bytes,
            };
            return this.#buildReservation(claim, priority);
          });
        }
        if (attempt === 0 && canResample) {
          continue;
        }
        throw new FileAdmissionError('storage_capacity_unavailable');
      }
      throw new FileAdmissionError('storage_capacity_unavailable');
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (cause instanceof FileAdmissionError) throw cause;
      throw new FileAdmissionError('storage_capacity_unavailable', { cause });
    }
  }

  /** Legacy synchronous capacity check sharing the same policy and arithmetic as async admission. */
  private assertCapacity(
    pool: FileCapacityPool,
    additionalBytes: bigint,
    priority: 'ordinary' | 'control',
    expectedDev: bigint
  ): void {
    const observedSiblings =
      priority === 'ordinary'
        ? classifySiblingBindingsSync(this.#source, this.#activePolicyBinding())
        : new Map<symbol, bigint>();
    const state = this.#availableBytes
      ? undefined
      : statfsSync(capacityPath(this.root), { bigint: true });
    const available = this.#availableBytes ? this.#availableBytes() : freeBytesFromStatfs(state!);
    if (typeof available !== 'bigint' || available < 0n) {
      throw new FileAdmissionError('storage_capacity_unavailable');
    }
    const rechecked = { dev: 0n };
    capacityPath(this.root, true, rechecked);
    if (rechecked.dev !== expectedDev) {
      throw new FileAdmissionError('storage_capacity_unavailable');
    }
    const reserve = computeApplicableReserve(
      this.#source,
      pool,
      expectedDev,
      priority,
      this.#reserveBytes,
      observedSiblings
    );
    if (available < reserve + pool.reservedBytes + additionalBytes) {
      throw new FileAdmissionError('storage_capacity_unavailable');
    }
  }

  async #sampleAvailableAsync(existingPath: string): Promise<bigint> {
    if (this.#availableBytes) {
      const value = await this.#availableBytes();
      if (typeof value !== 'bigint' || value < 0n) {
        throw new FileAdmissionError('storage_capacity_unavailable');
      }
      return value;
    }
    return freeBytesFromStatfs(await statfs(existingPath, { bigint: true }));
  }

  #assertClaimSync(
    claim: ReservedDeviceClaim,
    priority: 'ordinary' | 'control',
    isReleased: () => boolean
  ): void {
    try {
      if (isReleased()) throw new FileAdmissionError('storage_capacity_unavailable');
      for (const targetPath of claim.paths) {
        const observed = { dev: 0n };
        capacityPath(targetPath, true, observed);
        if (observed.dev !== claim.dev) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
      }
      const checker = claim.paths[0] === this.root ? this : this.forPath(claim.paths[0]!);
      checker.assertCapacity(claim.pool, 0n, priority, claim.dev);
      for (const targetPath of claim.paths) {
        const rechecked = { dev: 0n };
        capacityPath(targetPath, true, rechecked);
        if (rechecked.dev !== claim.dev) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
      }
      if (isReleased()) throw new FileAdmissionError('storage_capacity_unavailable');
    } catch (cause) {
      if (cause instanceof FileAdmissionError) throw cause;
      throw new FileAdmissionError('storage_capacity_unavailable', { cause });
    }
  }

  async #assertClaimAsync(
    claim: ReservedDeviceClaim,
    priority: 'ordinary' | 'control',
    isReleased: () => boolean
  ): Promise<void> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (isReleased()) throw new FileAdmissionError('storage_capacity_unavailable');
        const observedSiblings =
          priority === 'ordinary'
            ? await classifySiblingBindingsAsync(this.#source, this.#activePolicyBinding())
            : new Map<symbol, bigint>();
        let samplePath: string | undefined;
        for (const targetPath of claim.paths) {
          const resolved = await resolveCapacityTargetAsync(targetPath);
          if (resolved.dev !== claim.dev) {
            throw new FileAdmissionError('storage_capacity_unavailable');
          }
          samplePath ??= resolved.path;
        }
        const startReserved = claim.pool.reservedBytes;
        const startGranted = claim.pool.totalGrantedBytes;
        const available = await this.#sampleAvailableAsync(samplePath!);
        await Promise.all(
          claim.paths.map(async (targetPath) => {
            const rechecked = await resolveCapacityTargetAsync(targetPath);
            if (rechecked.dev !== claim.dev) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
          })
        );
        // Synchronous critical section: zero awaits between liveness, policy read, and comparison.
        if (isReleased()) throw new FileAdmissionError('storage_capacity_unavailable');
        if (typeof available !== 'bigint' || available < 0n) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
        const reserve = computeApplicableReserve(
          this.#source,
          claim.pool,
          claim.dev,
          priority,
          this.#reserveBytes,
          observedSiblings
        );
        const conservativeReserved = startReserved + (claim.pool.totalGrantedBytes - startGranted);
        if (available >= reserve + conservativeReserved) return;
        if (attempt === 0 && claim.pool.reservedBytes < conservativeReserved) continue;
        throw new FileAdmissionError('storage_capacity_unavailable');
      }
      throw new FileAdmissionError('storage_capacity_unavailable');
    } catch (cause) {
      if (cause instanceof FileAdmissionError) throw cause;
      throw new FileAdmissionError('storage_capacity_unavailable', { cause });
    }
  }

  #buildReservation(
    claim: ReservedDeviceClaim,
    priority: 'ordinary' | 'control'
  ): FileStorageReservation {
    let released = false;
    let allocatedPrepared = 0n;
    const isReleased = () => released;

    const recordWritten = (byteLength: number): void => {
      if (!Number.isSafeInteger(byteLength) || byteLength < 0 || released) {
        throw new FileAdmissionError('storage_capacity_unavailable');
      }
      const delta = BigInt(byteLength);
      if (delta > claim.remainingBytes) {
        throw new FileAdmissionError('storage_capacity_unavailable');
      }
      claim.remainingBytes -= delta;
      claim.pool.reservedBytes -= delta;
    };

    const assertReceivingDevice = async (path: string, openedDevice?: bigint): Promise<void> => {
      try {
        if (released) throw new FileAdmissionError('storage_capacity_unavailable');
        const observedDev =
          openedDevice !== undefined ? openedDevice : (await resolveCapacityTargetAsync(path)).dev;
        if (released || observedDev !== claim.dev) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
      } catch (cause) {
        if (cause instanceof FileAdmissionError) throw cause;
        throw new FileAdmissionError('storage_capacity_unavailable', { cause });
      }
    };

    const reservation: FileStorageReservation = {
      assertAvailable: () => {
        this.#assertClaimSync(claim, priority, isReleased);
      },
      assertAvailableAsync: () => this.#assertClaimAsync(claim, priority, isReleased),
      assertReceivingDevice,
      recordWritten,
      reduceTo: (bytes) => {
        if (
          released ||
          typeof bytes !== 'bigint' ||
          bytes < 0n ||
          bytes > claim.remainingBytes ||
          bytes < allocatedPrepared
        ) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
        const excess = claim.remainingBytes - bytes;
        claim.remainingBytes -= excess;
        claim.pool.reservedBytes -= excess;
      },
      release: () => {
        if (released) return;
        released = true;
        allocatedPrepared = 0n;
        claim.pool.reservedBytes -= claim.remainingBytes;
        claim.remainingBytes = 0n;
      },
      consumePrepared: (byteLength: number): FileStorageReservation => {
        if (!Number.isSafeInteger(byteLength) || byteLength < 0 || released) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
        const amount = BigInt(byteLength);
        if (amount > claim.remainingBytes - allocatedPrepared) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
        allocatedPrepared += amount;
        let subRemaining = amount;
        let subReleased = false;
        return {
          assertAvailable: () => {
            if (released || subReleased) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
          },
          assertAvailableAsync: async () => {
            if (released || subReleased) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
            await reservation.assertAvailableAsync();
            if (released || subReleased) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
          },
          assertReceivingDevice,
          recordWritten: (written) => {
            if (
              released ||
              subReleased ||
              !Number.isSafeInteger(written) ||
              written < 0 ||
              BigInt(written) > subRemaining
            ) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
            const delta = BigInt(written);
            subRemaining -= delta;
            allocatedPrepared -= delta;
            recordWritten(written);
          },
          reduceTo: (bytes) => {
            if (
              released ||
              subReleased ||
              typeof bytes !== 'bigint' ||
              bytes < 0n ||
              bytes > subRemaining
            ) {
              throw new FileAdmissionError('storage_capacity_unavailable');
            }
            const diff = subRemaining - bytes;
            subRemaining = bytes;
            allocatedPrepared -= diff;
          },
          release: () => {
            if (subReleased) return;
            subReleased = true;
            if (!released) {
              allocatedPrepared -= subRemaining;
            }
            subRemaining = 0n;
          },
        };
      },
    };
    return reservation;
  }
}
