import { parentPort, workerData } from 'node:worker_threads';
import { Bash, parse } from 'just-bash';
import {
  NOTEBOOK_EDITING_COMMANDS,
  NOTEBOOK_EDITING_LIMITS,
  NotebookEditingFs,
  type NotebookEditingWorkerData,
  type NotebookEditingWorkerRequest,
} from './notebook-agent-editing.js';
import { NotebookError } from './notebook-error.js';

if (!parentPort)
  throw new Error('The notebook editing interpreter requires its dedicated worker thread.');
const port = parentPort;

const data = workerData as NotebookEditingWorkerData;
if (
  !data ||
  typeof data.initial !== 'object' ||
  data.initial === null ||
  !Array.isArray(data.basePaths) ||
  !Array.isArray(data.selected)
)
  throw new Error('Invalid notebook editing worker input.');

/** Owns the volatile Turn filesystem off NanoCore Main; the editing facade serializes every request. */
const fs = new NotebookEditingFs(data.initial, new Set(data.basePaths), new Set(data.selected));

function postFailure(id: number, error: unknown) {
  port.postMessage({
    id,
    kind: 'error',
    name: error instanceof Error ? error.name : '',
    syntax: error instanceof SyntaxError,
    notebook:
      error instanceof NotebookError
        ? {
            code: error.code,
            ...(error.currentRevision === undefined
              ? {}
              : { currentRevision: error.currentRevision }),
            ...(error.diagnostics === undefined ? {} : { diagnostics: error.diagnostics }),
          }
        : undefined,
  });
}

async function snapshotFiles(id: number) {
  const files: Record<string, string> = {};
  for (const path of fs.getAllPaths()) {
    if (!path.startsWith('/notebook/') || !(await fs.stat(path)).isFile) continue;
    files[path.slice('/notebook/'.length)] = await fs.readFile(path);
  }
  port.postMessage({ id, kind: 'snapshot', files });
}

async function executeScript(request: Extract<NotebookEditingWorkerRequest, { kind: 'execute' }>) {
  // Each interpreter shares only the admitted filesystem, not shell variables, plugins or ambient state.
  const bash = new Bash({
    fs,
    cwd: '/notebook',
    env: {},
    commands: [...NOTEBOOK_EDITING_COMMANDS],
    executionLimitProfile: 'hardened',
    executionLimits: {
      maxSourceBytes: NOTEBOOK_EDITING_LIMITS.scriptBytes,
      maxOutputSize: NOTEBOOK_EDITING_LIMITS.outputBytes,
      maxFileSystemBytes: NOTEBOOK_EDITING_LIMITS.workspaceBytes,
      maxExecutionTimeMs: request.maxExecutionTimeMs,
    },
  });
  const result = await bash.exec(request.script, { rawScript: true });
  let syntaxError = false;
  // The interpreter folds parser errors into exit 2; a command can also exit 2 normally.
  if (result.exitCode === 2) {
    try {
      parse(request.script);
    } catch {
      syntaxError = true;
    }
  }
  port.postMessage({
    id: request.id,
    kind: 'executed',
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    syntaxError,
  });
}

port.on('message', (request: NotebookEditingWorkerRequest) => {
  void (async () => {
    try {
      if (request.kind === 'snapshot') await snapshotFiles(request.id);
      else if (request.kind === 'execute') await executeScript(request);
    } catch (error) {
      postFailure(request.id, error);
    }
  })();
});
