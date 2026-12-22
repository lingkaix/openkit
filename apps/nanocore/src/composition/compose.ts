import type { JsonOperationId } from '@openkit/app-api-schemas';
import type { AdmissionReaders } from '../operation-admission.js';
import type { OperationImplementations } from '../operation-contract.js';
import {
  createOperationEngine,
  type EntryPort,
  unavailableOperations,
} from '../operation-invocation.js';
import type { FileBodyHandler } from '../operation-json-routes.js';
import type { CommandIntentCheck } from '../pending-request-operations.js';
import type { CoreModule, CoreServices, LiveFacts } from './core-module.js';
import { createModules } from './modules.js';

/** The owner modules of the running process and what they supply together. */
export interface CoreComposition {
  readonly services: CoreServices;
  readonly modules: readonly CoreModule[];
  readonly fileBodies: Readonly<Partial<Record<JsonOperationId, FileBodyHandler>>>;
  /** Wraps mutating HTTP file-body routes in the shared in-flight command counter. */
  readonly trackMutating: <R>(run: () => Promise<R>) => Promise<R>;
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
    'admission' | 'invoke' | 'commandIntentChecks' | 'readInFlightCommandCount'
  >,
  facts: LiveFacts
): CoreComposition {
  const readers: AdmissionReaders = {};
  const admission = { dataRoot: base.dataRoot, runtimeConfig: base.runtimeConfig, readers };
  const commandIntentChecks: Record<string, CommandIntentCheck> = {};
  let inFlightMutatingCommands = 0;
  const trackMutating = async <R>(run: () => Promise<R>): Promise<R> => {
    inFlightMutatingCommands += 1;
    try {
      return await run();
    } finally {
      inFlightMutatingCommands -= 1;
    }
  };
  let engine: EntryPort | undefined;
  const services: CoreServices = {
    ...base,
    admission,
    commandIntentChecks,
    readInFlightCommandCount: () => inFlightMutatingCommands,
    invoke: (id, value, entry) => {
      if (!engine) throw new Error('An operation was invoked while the modules were created.');
      return engine(id, value, entry);
    },
  };
  const modules = createModules(services);
  const operations: Partial<OperationImplementations> = {};
  const fileBodies: Partial<Record<JsonOperationId, FileBodyHandler>> = {};
  for (const module of modules) {
    join(operations, module.operations, module.owner);
    join(readers, module.readers, module.owner);
    join(facts, module.facts, module.owner);
    join(fileBodies, module.fileBodies, module.owner);
    join(commandIntentChecks, module.commandIntentChecks, module.owner);
  }
  engine = createOperationEngine(operations, admission, { trackMutating }) as EntryPort;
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
