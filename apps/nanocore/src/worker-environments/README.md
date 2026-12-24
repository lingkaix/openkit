# Worker Environments

This directory lets an administrator look after the persistent storage of Workers, and prepare and activate another image for an Agent. `worker-environment-operation-implementations.ts` joins the operations `worker-environment.*`; the administration conversation uses the same ones.

## Persistent storage

`worker-environment-operations.ts` lists the storage of a Workspace, shows its state, chooses one for later work and purges one.

- The caller must be an administrator, and every Thread that contributed to the storage must be visible to them. Core checks this again before it asks the Host and before it answers. An answer never shows a path of the Host, a handle, a credential or the contents.
- A choice only checks and records what a person wants. The next Task takes it. An administrator can choose only storage in which nobody else worked.
- A purge erases the whole storage. It is refused while work that is waiting, running or part of an open Goal can still need it, and it names the exact revision that the person saw. Core first reserves the storage, then asks its Host, and stores one of three results: purged, kept, or unknown. A storage that no Host ever made needs no Host. When the Host does not prove the erasure before the deadline, the result is unknown, and Core sends no second deletion.

## A new image

1. **Prepare** (`worker-environment-preparation.ts`) takes a changed Agent configuration and lets the Host get or build the image. The answer comes at once, with a private Turn that shows the progress; closing the connection stops nothing. The result is an Artifact with the exact image and the names of its default environment values. Nothing is applied.
2. **Recover** reads the result of a preparation whose end was lost. It never starts the image work a second time.
3. **Activate** (`worker-environment-activation.ts`) needs a person who confirms exactly this candidate: the image, the defaults, the revision of the Agent file and the affected storage. Core inspects the image again, writes the Agent file, loads the configuration, and then replaces the affected Workers when the person asked for it. A repeat gets the first answer and repeats no step. When Core stops in between, its next start closes the activation as interrupted, and the same request answers `recovery_required`.

An activation is refused with `thread_busy` while other work runs in its Thread. Values of the default environment are taken over only with the activation; before that only their names are shown. An image that the Agent already uses can be activated again to confirm its defaults.

`packages/app-api-schemas` still has request and answer shapes for an operation "idle-stop". No such operation exists.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/storage/worker-environment-e2e.test.ts src/storage/worker-environment-preparation.test.ts src/storage/worker-storage-deletion.test.ts
```
