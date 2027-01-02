import { existsSync, readdirSync, watch } from 'node:fs';
import { join } from 'node:path';

export interface SnapshotStageHandle {
  readonly entered: Promise<{ readonly name: string; readonly stillPresent: () => boolean }>;
  readonly close: () => void;
}

export interface PublishedSnapshotHandle {
  readonly published: Promise<{ readonly name: string; readonly path: string }>;
  readonly close: () => void;
}

/** Watches the Workspace directory until a new Light App snapshot stage directory appears. */
export function waitForSnapshotStage(
  dataRoot: string,
  workspaceId: string,
  timeoutMs = 15_000
): SnapshotStageHandle {
  const dir = join(dataRoot, 'workspaces', workspaceId);
  const existing = new Set(readdirSync(dir).filter((name) => name.startsWith('.app-copy-')));
  let settle!: (value: { readonly name: string; readonly stillPresent: () => boolean }) => void;
  let fail!: (error: Error) => void;
  const entered = new Promise<{ readonly name: string; readonly stillPresent: () => boolean }>(
    (resolve, reject) => {
      settle = resolve;
      fail = reject;
    }
  );
  let watcher: ReturnType<typeof watch> | null = null;
  let done = false;
  const close = () => {
    clearTimeout(timer);
    watcher?.close();
    watcher = null;
  };
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    close();
    fail(new Error(`Timed out waiting for snapshot stage directory in ${dir}.`));
  }, timeoutMs);
  const finish = (name: string) => {
    if (done) return;
    done = true;
    close();
    const stagePath = join(dir, name);
    settle({ name, stillPresent: () => existsSync(stagePath) });
  };
  const findNew = () =>
    readdirSync(dir).find((name) => name.startsWith('.app-copy-') && !existing.has(name));
  watcher = watch(dir, (_event, filename) => {
    if (
      typeof filename === 'string' &&
      filename.startsWith('.app-copy-') &&
      !existing.has(filename)
    )
      finish(filename);
    else {
      const found = findNew();
      if (found) finish(found);
    }
  });
  const initial = findNew();
  if (initial) finish(initial);
  return { entered, close };
}

/** Watches a Light App directory until publishSnapshot moves a recovery copy into snapshots/<id>.sqlite. */
export function waitForPublishedSnapshot(
  dataRoot: string,
  workspaceId: string,
  appId: string,
  timeoutMs = 15_000
): PublishedSnapshotHandle {
  const appDir = join(dataRoot, 'workspaces', workspaceId, 'light-apps', appId);
  const snapshotsDir = join(appDir, 'snapshots');
  const existing = new Set(
    existsSync(snapshotsDir)
      ? readdirSync(snapshotsDir).filter((name) => name.endsWith('.sqlite'))
      : []
  );
  let settle!: (value: { readonly name: string; readonly path: string }) => void;
  let fail!: (error: Error) => void;
  const published = new Promise<{ readonly name: string; readonly path: string }>(
    (resolve, reject) => {
      settle = resolve;
      fail = reject;
    }
  );
  let appWatcher: ReturnType<typeof watch> | null = null;
  let snapshotsWatcher: ReturnType<typeof watch> | null = null;
  let done = false;
  const close = () => {
    clearTimeout(timer);
    appWatcher?.close();
    appWatcher = null;
    snapshotsWatcher?.close();
    snapshotsWatcher = null;
  };
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    close();
    fail(new Error(`Timed out waiting for published snapshot under ${snapshotsDir}.`));
  }, timeoutMs);
  const finish = (name: string) => {
    if (done) return;
    done = true;
    close();
    settle({ name, path: join(snapshotsDir, name) });
  };
  const scanSnapshots = () => {
    if (!existsSync(snapshotsDir)) return;
    const found = readdirSync(snapshotsDir).find(
      (name) => name.endsWith('.sqlite') && !existing.has(name)
    );
    if (found) finish(found);
  };
  const attachSnapshotsWatcher = () => {
    if (done || snapshotsWatcher || !existsSync(snapshotsDir)) return;
    snapshotsWatcher = watch(snapshotsDir, (_event, filename) => {
      if (typeof filename === 'string' && filename.endsWith('.sqlite') && !existing.has(filename))
        finish(filename);
      else scanSnapshots();
    });
    scanSnapshots();
  };
  if (existsSync(snapshotsDir)) {
    attachSnapshotsWatcher();
  } else {
    appWatcher = watch(appDir, (_event, filename) => {
      if (filename === 'snapshots' || existsSync(snapshotsDir)) attachSnapshotsWatcher();
    });
    if (existsSync(snapshotsDir)) attachSnapshotsWatcher();
  }
  return { published, close };
}
