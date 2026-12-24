# App Update

This directory lets an administrator update the server through a helper program on its host. Core cannot replace itself, so it only asks the helper and shows what the helper reports. [The operations manual](../../../../skills/openkit-ops/references/nanocore-operations.en.md) tells an operator how to update and what to do when it fails.

- `app-update-operations.ts` holds the operations. A model can never call them.
- `app-update-storage.ts` counts the work that an update would interrupt, without its content. Every open and closing Worker attempt and every running or waiting Turn counts, also an attempt that waits for its Host. When one Workspace cannot be read, the count is refused. The count informs a person; it does not stop new work.
- `host-request.ts` checks what goes to the helper and what comes back.
- `host-transport.ts` starts the helper over SSH with fixed arguments and a pinned host key. A prepared update keeps the connection with which it was prepared, also when the configuration changes later. When the helper ends without an answer, the server log gets only its exit code or signal (`app_update_helper_exit_before_envelope`), and the caller gets `app_update_unavailable`.

## Records

Core stores the Audit event of the start before it contacts the host, and the returned state before it answers. It never repeats a start. The receipt on the host and the Audit in Core are two records; neither proves the other.

`app_update_not_found` means that the helper can prove that it never had this request. When a receipt is missing, broken or removed, the answer is `app_update_recovery_required`: inspect the host before you do anything else, and do not send another start. Reading a receipt works also when the compatibility assessment is out of date; preparing and starting an update need a current one.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/app-update --maxWorkers=1 --no-file-parallelism
python3 -I -B scripts/docker/app-update-helper.test.py
```

These tests use stand-ins. They do not prove an update of a real host.
