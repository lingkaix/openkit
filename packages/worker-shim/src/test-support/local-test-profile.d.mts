export const SCRUBBED_AMBIENT_ENV_KEYS: readonly string[];

export function prepareIsolatedEnvironment(baseEnv?: NodeJS.ProcessEnv): Promise<{
  root: string;
  owned: unknown;
  env: NodeJS.ProcessEnv;
  cleanup(stopProved?: boolean): unknown;
}>;

export function buildVitestArgs(rawArgs?: readonly string[]): string[];

export function classifyLocalProfileFailure(input: {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  leakedProcesses: readonly string[];
  output?: string;
}): { classification: string; reason: string };

export function runLocalTestProfile(options?: {
  args?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  cwd?: string;
  vitestCliPath?: string;
  streamOutput?: boolean;
  leakSettleMs?: number;
  leakGraceMs?: number;
}): Promise<{
  classification: string;
  durationMs: number;
  exitCode: number;
  leakedProcesses: string[];
  reason: string;
  signal: NodeJS.Signals | null;
}>;
