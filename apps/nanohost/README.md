# NanoHost (`@openkit/nanohost`)

NanoHost is the program on a Linux machine that runs Workers for Core. It is one Rust program and runs as a systemd service. It holds one connection to NanoCore, runs a private Docker and a pinned [OpenShell](openshell/README.md) Gateway, and keeps the images, volumes and Sandboxes that Core orders. It decides nothing about people, work or permissions.

The promises are in [Runtime model](../../docs/core/runtime-model.md), [Sandbox](../../docs/core/sandbox.md) and [Fault tolerance](../../docs/core/fault-tolerance.md). `docs/core/nanohost-object-contract.json` has the exact rules of the exchange with Core.

## How it works

- **Orders.** Core sends the complete list of what must exist: images, Sandboxes, storage and transfers of files. The Host compares it with what it has, starts and stops what differs, and answers with its complete state. It repeats this after each change and at short intervals, also without a change. File contents travel on routes of their own. Concurrent Sandbox capacity defaults from the machine's RAM and disk and can be configured with `nanohost.maxSandboxes` (every value from 1 up, bounded by the machine ceiling). When memory or disk headroom runs low, new Sandbox starts wait with an explicit `host:memory` or `host:disk` reason while running Sandboxes, stops and transfers continue.
- **Runtime Epoch.** One Epoch is one start of the private containerd, Docker, network and Gateway. When one of these shared parts fails, or the Host can no longer trust it, the whole Epoch ends and systemd starts the service again. A new Epoch begins only after every process of the old one is gone.
- **Gateway health.** The Epoch member monitor checks `/openshell.v1.OpenShell/Health` on a fresh loopback connection every 15 seconds with a 10-second limit. A wrong release version ends the Epoch at once. Two consecutive unhealthy checks pause only new Sandbox starts (`waitsFor: ["gateway:health"]`) while running Workers, stops and image writes continue, and the next healthy check lifts the pause. Continuous unhealthy checks end the Epoch after 90 seconds while idle (no running Sandbox and no active image write) or after 300 seconds while work is active.
- **Lost connection.** The Host keeps its Epoch and its Sandboxes and connects again until Core answers. It is ready only after Core accepted it. Core refuses a second connection while the first one of this Host answers, so the Host closes the old one before it connects again. After repeated refusals it waits longer, up to four seconds.
- **Unknown results.** When the Host cannot prove a result, it says so. An open start or stop holds only its own Sandbox, with its place and its volume, until the Host proves the end or a new Epoch begins. The other Sandboxes go on. It never repeats a deletion blindly, and it never reports a Sandbox as gone without looking at Docker, the processes and the mounts. When an unprovable hold stays stuck and fills the Host's places, an operator restarts `openkit-nanohost.service` ([Free a held Sandbox place](../../skills/openkit-ops/references/nanocore-operations.en.md#free-a-held-sandbox-place-on-a-live-nanohost)), which interrupts every running Worker on that Host so the fresh Epoch settles the held places.
- **Archive presence.** The image worker checks one local digest under the store lock without importing or repairing it. A missing directory, unreadable file or interrupted check cannot establish that the archive is absent.
- **What stays.** Images, the volumes of Workers, the baselines for collecting files and the receipts of created Sandboxes lie outside the Epoch. A cleanup of the Epoch never touches them. Only an exact order of Core purges a volume. When the identity of the receipt store is lost but Worker volumes, receipts or the rebuild marker are still there, the Host does not start. The run folder of an earlier installation does not block a first start.
- **Secrets.** The Host reads its Token from one of two files with the mode `0600`. Secrets for a Worker stay in memory or in a temporary memory file, and never go to the log. The Host searches the files of a Worker for them before Core gets the files.
- **TLS.** Only a Core on the same machine may be reached without TLS. A wrong certificate ends the start.

## The code

Each directory of `src/` uses only the ones above it in this table. `main.rs` joins them.

| Directory | Responsibility |
| --- | --- |
| `contract/` | Shapes, limits and rules without any input or output, including the network policy of a Sandbox. |
| `exec_core/` | The decisions (`kernel.rs`, `host_control.rs`), the execution of attempts outside the main loop, the receipts, the Token files and temporary secrets. |
| `observe/` | The local inspection, the resource summary and traces. They never change work. |
| `durable_store/` | The images and the volumes. |
| `epoch_runtime/` | The Epoch: its processes, Docker, OpenShell, the connection into each Sandbox, and the proof that something is gone. |
| `session/` | The connection to NanoCore. |
| `workers/` | One attempt each: start and stop a Sandbox, get or build an image, move files, collect the changes of a Worker. |

[Worker file collection](src/workers/workspace_collect.rs) compares files with the previous head. One collection admits 256 MiB of changed content across both scans. Each scan can read 2 GiB, including ignore files and rereads. An unchanged file uses read capacity only. Collection uses the earlier of the transfer deadline and 120 seconds from the start of collection through candidate staging, including Git child waits. A scan timeout returns `effect_failed` without shortening the transfer budget. The 2 GiB physical store limit applies separately.

The code calls some parts "dormant": the renewal of provider credentials by OpenShell (`contract/openshell_provider*.rs`). Production does not use them to renew a credential.

NanoHost and NanoCore must have the same transport revision, which each takes from `apps/nanocore/src/hosts/nanohost-transport-revision.json` when it is built. They can come from different releases. Another revision ends the connection before any work (`nanohost_protocol_mismatch`).

## Install and operate

A release has one archive for `amd64` and one for `arm64`, with the program, the Gateway, the service unit and `install.sh`. The installer checks the machine against `deploy/host-manifest.json` and copies files; it never starts, stops or enables a service.

- [Getting started](../../skills/openkit-ops/references/getting-started.en.md) installs and enrolls a Host. It has the settings of `/etc/openkit/nanohost.env`.
- [NanoCore operations](../../skills/openkit-ops/references/nanocore-operations.en.md#replace-an-installed-nanohost-release) replaces a release, [recovers a Host](../../skills/openkit-ops/references/nanocore-operations.en.md#recover-a-nanohost-at-the-rebuild-bound) and [maintains images](../../skills/openkit-ops/references/nanocore-operations.en.md#maintain-local-worker-images).
- [Use a real host](../../docs/cookbooks/nanohost-real-use-host.md) prepares a machine for development, and [OpenShell upgrade](../../docs/cookbooks/openshell-upgrade.md) changes the Gateway.

systemd runs the service with a private `/run` mount so the machine's Docker socket stays hidden whether host Docker is absent, running, or starts later, and restarts the service after a failure with growing pauses up to 5 minutes. After 60 seconds of continuous connected, ready operation, NanoHost resets systemd's restart backoff so a later failure recovers promptly. It does not restart after exit status 78: then no Token can be used or Core refused it, and an administrator must issue a new one first.

`nanohost inspect` shows a root user what the running Host is, without changing it. It reads `{"nonce":"<64 lowercase hexadecimal characters>"}` from its input and repeats the nonce in the answer.

Traces go to a collector only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. They have the kind of each operation and whether it returned, and no content.

## Commands

Some tests start the built NanoCore, so build it first, from the repository root: `pnpm exec turbo run build --filter='@openkit/nanocore...'`. Then:

```bash
pnpm --filter @openkit/nanohost build
pnpm --filter @openkit/nanohost test
pnpm --filter @openkit/nanohost lint
pnpm --filter @openkit/nanohost format
```

`mise.toml` pins the Rust version. The tests run one at a time, because several starts at once take longer than their time limit. `src/session_test_peer.rs` starts the built Core; `CorePeer` in `src/boundary_tests/test_support/session_fixture.rs` is a scripted Core for exchanges that a test must hold back or count. `src/boundary_tests/core_command_tests.rs` runs `apps/nanocore/src/test-support/host-commands.mjs` against the built Core to print every command that Core can send and checks that the Host accepts each one. `node --test tests/nanohost-transport-assumptions.test.mjs` checks the assumptions about OpenShell.

Tests with `#[ignore]` need a prepared machine, for example root in its own namespaces, a real Gateway or a real collector. The ordinary run says nothing about them; their text says what each one needs. Run one with its exact name, `--ignored` and `--exact`, and check that it ran. `epoch_runtime::epoch_coordinator::tests::nhc_imp_5o_private_member_resolver_mount_drives_real_dns` has no recorded run on the current code.
