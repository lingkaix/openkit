import type { JsonOperationId } from '@openkit/app-api-schemas';
import { createSignInLimiter } from '../auth/sign-in-limiter.js';
import type { CommandIntentCheck } from '../history/pending-request-operations.js';
import { type AdmissionReaders, callableOperations } from '../operation-admission.js';
import type { OperationImplementations } from '../operation-contract.js';
import {
  createOperationEngine,
  type EntryPort,
  unavailableOperations,
} from '../operation-invocation.js';
import type { FileBodyHandler } from '../operation-json-routes.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { CoreModule, CoreServices, LiveFacts } from './core-module.js';
import { createModules } from './modules.js';

const UPDATE_COORDINATION_OPERATIONS: ReadonlySet<JsonOperationId> = new Set([
  'app-update.prepare',
  'app-update.start',
]);

/**
 * Every other command counts as one writer of files from its admission to its answer. So a deployment
 * backup, which waits for the writers, holds the whole command or nothing of it. These commands wait
 * for a model, a build, another service or the other commands, so the backup does not wait for them.
 * The owner of the files counts each change that is made inside them.
 */
const NOT_ONE_FILE_CHANGE: ReadonlySet<JsonOperationId> = new Set([
  ...UPDATE_COORDINATION_OPERATIONS,
  'backup.create',
  'administration.conversation-submit',
  'composer.transcribe',
  'knowledge.context.prepare',
  'knowledge.maintain',
  'knowledge.retrieval',
  'knowledge.server.maintain',
  'knowledge.server.tell',
  'knowledge.tell',
  'memory.maintain',
  'memory.tell',
  'workspace.repository-supply',
]);

/** Tracks live mutating commands at Entry while excluding app-update coordination commands that poll preflight. */
export function createInFlightMutatingCommandCounter(): {
  readonly readCount: () => number;
  readonly trackMutating: <R>(id: JsonOperationId, run: () => Promise<R>) => Promise<R>;
} {
  let inFlightMutatingCommands = 0;
  return {
    readCount: () => inFlightMutatingCommands,
    trackMutating: async <R>(id: JsonOperationId, run: () => Promise<R>): Promise<R> => {
      if (UPDATE_COORDINATION_OPERATIONS.has(id)) {
        return await run();
      }
      inFlightMutatingCommands += 1;
      try {
        return await run();
      } finally {
        inFlightMutatingCommands -= 1;
      }
    },
  };
}

/** The owner modules of the running process and what they supply together. */
export interface CoreComposition {
  readonly services: CoreServices;
  readonly modules: readonly CoreModule[];
  readonly fileBodies: Readonly<Partial<Record<JsonOperationId, FileBodyHandler>>>;
  /** Wraps mutating HTTP file-body routes in the shared in-flight command counter. */
  readonly trackMutating: <R>(id: JsonOperationId, run: () => Promise<R>) => Promise<R>;
  /** JSON operations without an owner. Each of them answers 503. */
  readonly unavailable: readonly JsonOperationId[];
}

/**
 * Creates every owner module and joins their operations, readers, checks and facts.
 *
 * Two modules that supply the same member stop the start: one of them would silently win otherwise.
 *
 * @param base The process services that exist before the modules.
 * @param facts Receives the live facts of the modules; configuration and readiness read it later.
 */
export function composeCore(
  base: Omit<
    CoreServices,
    | 'admission'
    | 'invoke'
    | 'callable'
    | 'commandIntentChecks'
    | 'readInFlightCommandCount'
    | 'signInLimiter'
  >,
  facts: LiveFacts
): CoreComposition {
  const readers: AdmissionReaders = {};
  const admission = { dataRoot: base.dataRoot, runtimeConfig: base.runtimeConfig, readers };
  const commandIntentChecks: Record<string, CommandIntentCheck> = {};
  const mutatingCounter = createInFlightMutatingCommandCounter();
  const trackMutating = mutatingCounter.trackMutating;
  const trackCommand: CoreComposition['trackMutating'] = (id, run) =>
    trackMutating(id, () =>
      NOT_ONE_FILE_CHANGE.has(id) ? run() : getCoreStorageClient(base.dataRoot).asFileWriter(run)
    );
  const operations: Partial<OperationImplementations> = {};
  let engine: EntryPort | undefined;
  const services: CoreServices = {
    ...base,
    admission,
    commandIntentChecks,
    signInLimiter: createSignInLimiter({ dataRoot: base.dataRoot }),
    readInFlightCommandCount: mutatingCounter.readCount,
    invoke: (id, value, entry) => {
      if (!engine) throw new Error('An operation was invoked while the modules were created.');
      return engine(id, value, entry);
    },
    callable: (entry) =>
      callableOperations(admission, entry, Object.keys(operations) as JsonOperationId[]),
  };
  const modules = createModules(services);
  const fileBodies: Partial<Record<JsonOperationId, FileBodyHandler>> = {};
  for (const module of modules) {
    join(operations, module.operations, module.owner);
    join(readers, module.readers, module.owner);
    join(facts, module.facts, module.owner);
    join(fileBodies, module.fileBodies, module.owner);
    join(commandIntentChecks, module.commandIntentChecks, module.owner);
  }
  engine = createOperationEngine(operations, admission, {
    trackMutating: trackCommand,
  }) as EntryPort;
  return {
    services,
    modules,
    fileBodies,
    trackMutating,
    unavailable: unavailableOperations(operations),
  };
}

function join<T extends object>(all: T, own: Partial<T> | undefined, owner: string): void {
  for (const [name, value] of Object.entries(own ?? {})) {
    if (Object.hasOwn(all, name))
      throw new Error(`${name} has a second owner in the composition: ${owner}.`);
    Object.assign(all, { [name]: value });
  }
}
