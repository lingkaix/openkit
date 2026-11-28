import { readdirSync, readFileSync } from 'node:fs';

/**
 * Reads one positive-PID process identity without signaling it.
 *
 * The identity contains `pid`, `ppid`, kernel `startTime`, and exact `argv`; `startTime`
 * distinguishes PID reuse.
 *
 * @param {number} pid Positive process id to observe.
 * @returns {object | undefined} Process identity, or undefined when the process or a complete record is absent.
 */
export function readPosixProcess(pid) {
  const metadata = readPosixProcessMetadata(pid);
  if (!metadata) return undefined;
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (argv.length === 0) return undefined;
    return { ...metadata, argv };
  } catch {
    return undefined;
  }
}

/**
 * Reads the exact target process tree through Linux's child-owner links.
 *
 * The traversal never scans `/proc` or opens sibling process arguments.
 *
 * @param {number} pid Positive root process id.
 * @returns {object[]} Root and descendant identities observed before a race or exit.
 */
export function readPosixProcessTree(pid) {
  const identities = [];
  const visited = new Set();
  const visit = (currentPid) => {
    if (visited.has(currentPid)) return;
    visited.add(currentPid);
    const identity = readPosixProcess(currentPid);
    if (!identity) return;
    identities.push(identity);
    for (const childPid of readPosixChildPids(currentPid)) visit(childPid);
  };
  visit(pid);
  return identities;
}

/**
 * Reports whether the exact observed process incarnation remains present.
 *
 * PID reuse is not treated as survival: the kernel start time and complete argument vector
 * must both match the original observation.
 *
 * @param {object} identity Previously observed process identity.
 * @returns {boolean} True only when the same process incarnation is present.
 */
export function samePosixProcessPresent(identity) {
  const current = readPosixProcess(identity.pid);
  return (
    current?.startTime === identity.startTime &&
    JSON.stringify(current.argv) === JSON.stringify(identity.argv)
  );
}

/** Reads direct children of one positive process id without scanning sibling processes. */
export function readPosixChildren(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  return readPosixChildPids(pid)
    .map((childPid) => readPosixProcess(childPid))
    .filter((identity) => identity !== undefined);
}

/** Reads process parenthood without opening the process argument vector. */
function readPosixProcessMetadata(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return undefined;
    // Fields after comm start at field 3, so field 22 (`starttime`) is index 19.
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/u);
    const startTime = fields[19];
    const ppid = Number(/^PPid:\s*(\d+)$/mu.exec(status)?.[1]);
    if (!startTime || !Number.isSafeInteger(ppid)) return undefined;
    return { pid, ppid, startTime };
  } catch {
    return undefined;
  }
}

/** Reads child ids from every target thread; Worker-spawned children belong to that thread. */
function readPosixChildPids(pid) {
  const children = new Set();
  let tids;
  try {
    tids = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  for (const tid of tids) {
    if (!/^\d+$/u.test(tid)) continue;
    try {
      const ids = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8');
      for (const value of ids.trim().split(/\s+/u).filter(Boolean)) {
        const childPid = Number(value);
        if (Number.isSafeInteger(childPid) && childPid > 0) children.add(childPid);
      }
    } catch {
      // A thread can exit between enumeration and reading its child list.
    }
  }
  return [...children];
}
