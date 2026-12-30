import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  WorkerAdapterLlmRoute,
  WorkerAdapterResult,
  WorkerResidentTurnInput,
} from '../adapter-registry.js';

export interface OpRecord {
  readonly input?: string;
  readonly op: string;
  readonly prompt?: string;
  readonly status?: string;
  readonly turnId?: string;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function credential(): string {
  return randomBytes(32).toString('base64url');
}

export function digestOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readOps(root: string): OpRecord[] {
  const path = join(root, 'ops.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as OpRecord);
}

export async function proceed(root: string): Promise<void> {
  await writeFile(join(root, 'proceed'), '1');
}

export function qualificationObservers(hostMs: number, pendingMs: number) {
  async function waitMark(root: string, name: string): Promise<void> {
    const path = join(root, name);
    const started = Date.now();
    while (!existsSync(path)) {
      if (Date.now() - started > hostMs) throw new Error(`missing host mark ${name}`);
      await delay(15);
    }
  }

  async function hostPid(root: string): Promise<number> {
    const started = Date.now();
    const path = join(root, 'host.pid');
    while (!existsSync(path)) {
      if (Date.now() - started > hostMs) throw new Error('missing host pid');
      await delay(15);
    }
    return Number((await readFile(path, 'utf8')).trim());
  }

  async function settledStatus(
    settled: Promise<WorkerAdapterResult>
  ): Promise<WorkerAdapterResult['status'] | 'pending' | 'rejected'> {
    return Promise.race([
      settled.then(
        (result) => result.status,
        () => 'rejected' as const
      ),
      delay(pendingMs).then(() => 'pending' as const),
    ]);
  }

  return { hostPid, settledStatus, waitMark };
}

export const { hostPid, settledStatus, waitMark } = qualificationObservers(8_000, 400);

export async function makeRoot(
  prefix: string,
  roots: string[]
): Promise<{
  readonly root: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly work: string;
  readonly turnDirectory: string;
  readonly controlRoot: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(root);
  const home = join(root, 'home');
  const stateRoot = join(root, 'state');
  const work = join(root, 'work');
  const turnDirectory = join(root, 'turn');
  const controlRoot = join(root, 'control');
  for (const path of [home, stateRoot, work, turnDirectory, controlRoot]) {
    await mkdir(path, { recursive: true });
  }
  return { root, home, stateRoot, work, turnDirectory, controlRoot };
}

export async function makeExecutable(path: string): Promise<void> {
  await chmod(path, 0o755);
}

export function llmRoute(model = 'logical-a'): WorkerAdapterLlmRoute {
  return {
    credentialVisibility: 'placeholder',
    endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
    id: 'logical-a',
    model,
    modelParameters: {
      contextWindow: 32_000,
      inputModalities: ['text'],
      maxOutputTokens: 4_000,
      reasoning: false,
    },
    providerInstanceId: 'provider-a',
  };
}

export function turnInput(
  prompt: string,
  turnId: string,
  work: string,
  turnDirectory: string
): WorkerResidentTurnInput {
  const route = llmRoute();
  return {
    allowedLlmRoutes: [route],
    llmRoute: route,
    mcpServerIds: [],
    runtimeCapture: {
      captureCoverage: { scope: 'server', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'package-qual',
    },
    skillTargetPaths: [],
    turnDirectory,
    turnId,
    turnInput: prompt,
    workingDirectory: work,
  };
}
