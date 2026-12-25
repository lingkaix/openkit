import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { PassThrough } from 'node:stream';

/** Writable-stream fake child process shared by worker-shim tests. */
export type FakeChildProcess = Omit<
  ChildProcessWithoutNullStreams,
  'stdin' | 'stdout' | 'stderr' | 'pid' | 'exitCode' | 'signalCode'
> & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};
