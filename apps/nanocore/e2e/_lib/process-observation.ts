import { join } from 'node:path';
import {
  readPosixChildren,
  readPosixProcess,
  readPosixProcessTree,
  samePosixProcessPresent,
} from '../../../../tests/support/posix-process-observation.mjs';

export { readPosixProcess, readPosixProcessTree, samePosixProcessPresent };

/** Posix process identity observed through `/proc`; `startTime` distinguishes PID reuse. */
export interface PosixProcessIdentity {
  /** Positive process id. */
  pid: number;
  /** Parent process id at observation time. */
  ppid: number;
  /** Kernel start-time tick value for this exact process incarnation. */
  startTime: string;
  /** Exact NUL-separated process arguments. */
  argv: string[];
}

/**
 * Finds the exact Retrieval Kernel service children owned by one fixture Core process.
 *
 * @param corePid Positive fixture-owned NanoCore process id.
 * @param dataRoot Fixture-owned NanoCore data root.
 * @returns Matching direct child identities.
 */
export function findRetrievalKernelChildren(
  corePid: number,
  dataRoot: string
): PosixProcessIdentity[] {
  const storeRoot = join(dataRoot, 'server', 'indexes', 'retrieval');
  return (readPosixChildren(corePid) as PosixProcessIdentity[]).filter((identity) => {
    const sources = argumentAfter(identity.argv, '--sources');
    const store = argumentAfter(identity.argv, '--store');
    return (
      identity.argv[0]?.endsWith('/retrieval-kernel') === true &&
      identity.argv[1] === 'service' &&
      sources === dataRoot &&
      store === storeRoot
    );
  });
}

/** Returns the value following one exact process argument. */
function argumentAfter(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
}
