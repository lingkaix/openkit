# Bootstrap

This directory owns NanoCore process startup and shutdown checks around the data root, policy kernel, Vault, readiness, and boot audit trail.

## Boundaries

- Keep boot phases, phase ordering, the data-root lock, boot policy checks, Vault readiness, shutdown deadlines, and boot audit records here.
- The data-root instance lock uses `flock` on an open descriptor for the existing `server/runtime` directory. Node keeps that descriptor until release; the kernel releases it on process death. After acquisition the shared lock proves that the descriptor still names the live directory by device and inode. Holder metadata uses the runtime directory path on every supported source host, with the same device-and-inode check before heartbeat writes and removal so whole-root replacement cannot redirect them; trusted whole-root publication rebinds the path only after renaming the locked root. Release removes only metadata carrying the same stable holder identity; a successor record survives. The JSON holder file and heartbeat remain diagnostic and the file is removed on orderly release. Source deployments need the util-linux-compatible `flock` utility that the App image already provides.
- `../index.ts` composes the process lifecycle and starts the server after required phases succeed.
- Same-Epoch recovery completes a prepared Create without a Volume write when the exact Workspace outbox still shows that no reservation was requested and the Volume lineage agrees. A recorded reservation request with a missing or older binding holds until exact release or a later generation is proved. Restart checks the RuntimeTarget set while the instance lock is held and transport admission is closed. An empty set needs no native publication; every retained target still requires the native restart fence and its FULL acknowledgement before recovery proceeds.
- Same-Epoch Create cleanup rechecks the original Volume lineage before backend retirement. The original attached generation releases through its owner. A later generation serves as release readback and keeps its current reservation.
- Preserve each phase's critical or non-critical failure semantics and fail closed before unsafe mutation or network exposure.
- Server-authority SQLite integrity failure stays critical: do not replace the database, initialize local identity, issue bootstrap credentials or bind the listener. Workspace authority failure instead records a process-local quarantine in `readiness.ts`; storage opens and recovery consumers share that admission result. Keep the original bytes in place and serve healthy siblings. User-private failure blocks only its dependents. Local boot invokes the shared Personal provisioner, which skips a quarantined current home and can provision a fresh successor only after terminal retirement; a quarantined Personal Workspace retains its diagnosis and bytes without preventing healthy scopes from serving.
- The migrations phase rebuilds a Workspace derived index set only when that set is missing or invalid. A completed rebuild records `storage.index-rebuilt` with no blocks on ready storage and does not degrade readiness. An isolated rebuild failure records scoped index unavailability without refusing healthy authority. File-backed authority validates before any rebuild or recovery mutation.
- After the fixed critical boot phases, the composition root probes the supervised retrieval service without source access. An unavailable child is contained and dependent retrieval requests fail explicitly; it does not create another critical startup phase. Shutdown closes owned retrieval children under the existing process deadline.
- Product request handling and the one-time server owner credential flow belong outside this directory.

## Verification

Run the focused phase-order, lock, policy, Vault, readiness, shutdown, and audit tests affected by the change, followed by the package gates in the [NanoCore source guide](../README.md).

All three boot lifecycle Audit publishers emit the shared retained SQL v1 marker for their native phase/readiness JSON. There is no product boot-Audit payload reader; inspection tests read raw SQLite rows. No historical reader or replay mechanism is added for this writer-only boundary. General Audit projection remains with its existing owner.

Personal Workspace boot resolution uses the Core User current binding. Terminal retirement permits a fresh successor through the shared idempotent provisioner; a quarantined current home remains excluded. The retirement operation itself never opens or modifies the retired Workspace, and succession does not move its history or User Memory.

Workspace recovery rebuilds the existing mutation fence from its quarantine census before recurrence scanners start. Prepared MOVE and unfinished manual captures stay closed across restart, including repeated inspection of an already refused scope; index-only degradation leaves mutation admission unchanged.

When exactly one Core recovery owns a refused target, the restored closure records that admission's identity, revision and candidate. Explicit recovery can rejoin only that same closure after fresh Core and recovery-only authority checks; release returns it to quarantine. Generic refusals provide no recovery permission, and this join neither clears readiness nor composes live recovery operations.

Before scoped migrations, restart abandons only an explicitly automatic, active capture with no local seal. This uses the existing capture decision owner while the data-root lock is held and before native/request publishers start. An absent origin column supplies no automatic proof; manual, sealed, ambiguous and independently refused scopes keep their existing inspection and quarantine.

Exact target recovery may settle only its current recovery diagnosis after the original Core result and target Store/config validation, under the same live freeze. Independent index, retirement and sibling failures remain; a finished result alone never opens serving admission.

A single valid active SQL capture without a competing Core recovery restores its exact capture identity in the same recovery closure. Explicit recovery can rejoin that identity after fresh retained-state checks. Multiple active captures, unrelated authority failures and plain ownerless closures confer no native publication permission; release keeps the original exclusion.

An abandoned capture whose original seal still exists remains recovery-quarantined. The existing SQL decision and seal presence identify interrupted retirement without a new durable state. Explicit recovery must retire that exposure before source readmission.

An abandoned capture with no visible seal is admitted only after the existing startup owner synchronizes that absence in its canonical parent. A failed parent sync retains exact recovery quarantine; visible absence alone cannot discharge interrupted retirement.

Scope quarantine readiness retains the first unsupported canonical required-feature identifier from envelope admission. It carries no parser text, retained payload or host path; healthy sibling admission stays independent.

Signal handlers register before boot phases. Partial shutdown closes only initialized resources under the same process deadline; cancellation prevents later phases and startup work. Readiness reads current Vault health, current Gateway route eligibility and Provider readiness, current scoped index admission facts, and the active secure NanoHost listener leaf expiry already admitted with boot TLS material. It does not probe a provider or host or infer network health. Live non-critical recovery does not clear critical failures or shutdown admission closure.

Boot start, outcome and orderly shutdown prepare their original two-row Audit tuple for the existing Core native writer and await its FULL acknowledgement. Migrations precede the first native open; listener closure and Vault lock precede shutdown Audit, and native closure follows that acknowledgement. The existing process deadline remains a crash boundary: it reports unknown pending Audit durability and never opens a replacement writer.

Audit admission depends on successful Core migrations, not on boot-start Audit success. A migration failure retains its original process diagnostic and cannot trigger a migration-capable native open through boot-outcome or partial-shutdown Audit.

Real source-process retirement fixtures use the invocation-private, freshly compiled native Worker from global setup. The source entry, real native owner, exclusion assertions and original startup/shutdown bounds remain unchanged.

Readiness uses the existing OperationError constructor directly from operation-error-core. Its scope refusal does not load the native Worker transport through error projection.

Boot reaps terminal Workspace roots from the retained lifecycle row before scoped writable opens. Archived and restoring Workspace databases use the selected generation for read-only validation. Boot skips their ordinary writer migration and recovery. The Workspace owner resolves an interrupted restore against the intact predecessor.
