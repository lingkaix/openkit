# NanoHost Real-Use Host

`a1` is a production host now. Do not run this fixture on it. The commands below still name that host and stay here until the fixture has another one.

Use this workflow before a real NanoHost acceptance attempt on the configured lowercase `a1` SSH target. It prepares only the admitted Node projection, observes the checksum-verified bundled capability profile, observes existing NanoHost readiness, and cleans the attempt. It does not create a sandbox, run a worker Turn, or cause the faults under [Check Recovery From Host Faults](#check-recovery-from-host-faults).

The schema-version-2 profile requires executable regular non-symlink `/usr/bin/slirp4netns` and a usable resolver, without pinning a package version or digest. Provisioning does not install or upgrade that OS package; a missing executable or unmet capability blocks assertion and installation. Unavailable inspection fails closed as `cannot-check`. Ordinary bring-up remains prohibited until the manifest passes and a dedicated controlled NanoHost noninterference gate proves that start and stop leave the system Docker bridge, canonical nftables structure, business-container attachments, and build egress unchanged.

## Prerequisites

- Checking and installation, including staging verification, require Python 3.8 or later with its standard library at `/usr/bin/python3`; it is not a NanoHost service runtime dependency. Missing or unusable inspection yields one bounded `cannot-check` result and blocks installation.
- `ssh a1` reaches the reviewed execution host.
- NanoCore is already running in server mode with the configured NanoHost identity, deployment, and safe-sink credential paths.
- The reviewed `openkit-nanohost.service` and its required immutable artifacts are installed on A1.
- The attempt has one server-admin token in process environment only, and NanoCore enrollment has delivered one attempt-local NanoHost transport credential to a configured slot.

Never write tokens, cookies, private keys, or raw credential material into the repository or the retained result.

## Run

For a persistent installed, enrolled host taking a later release, use the [operator Skill replacement procedure](../../skills/openkit-ops/references/nanocore-operations.en.md#replace-an-installed-nanohost-release). Have an external Agent with authorized host tools preserve identity, enrollment and retained data. Do not run this fixture's bring-up or teardown on that persistent target. The fixture teardown contract below remains unchanged.

From the repository root, provision the only allowed host correction and then assert every admitted fact. Keep the original `openkit-nanohost-<tag>-linux-<arch>.tar.gz` archive beside the extracted candidate directory, or `./install.sh --check-host` returns `cannot-check` and reports `archive-missing` on stderr:

```bash
pnpm host:provision a1
OPENKIT_HOST_BUNDLE="/absolute/path/to/extracted/candidate" pnpm host:assert a1
```

Set the non-secret configured identity and deployment together with the attempt-local NanoCore URL and server-admin token, then observe readiness:

```bash
OPENKIT_HOST_BUNDLE="/absolute/path/to/extracted/candidate" \
OPENKIT_HOST_NANOCORE_URL="https://nanocore.example.invalid" \
OPENKIT_HOST_SERVER_ADMIN_TOKEN="$ATTEMPT_SERVER_ADMIN_TOKEN" \
OPENKIT_HOST_NANOHOST_IDENTITY_ID="nanohost-a1" \
OPENKIT_HOST_NANOHOST_DEPLOYMENT_ID="deployment-a1" \
pnpm host:nanohost:bring-up a1
```

The command starts only `openkit-nanohost.service`, polls only authenticated `POST /api/app/operations/nanohost.runtime-target`, accepts only the configured identity and deployment with a positive current generation and all three readiness booleans true, and runs teardown on success, failure, interruption, or timeout. Teardown stops the service and calls the existing decommission endpoint, which fences the identity and clears both configured credential slots.

Run teardown again after any caller-side failure; it is idempotent:

```bash
OPENKIT_HOST_NANOCORE_URL="https://nanocore.example.invalid" \
OPENKIT_HOST_SERVER_ADMIN_TOKEN="$ATTEMPT_SERVER_ADMIN_TOKEN" \
OPENKIT_HOST_NANOHOST_IDENTITY_ID="nanohost-a1" \
pnpm host:teardown a1
```

## Check Recovery From Host Faults

The Host tests check each rule of the recovery on its own. Only a real host shows that systemd, the kernel and Docker give the same result together. No committed runner does this; an authorized operator causes one fault at a time and keeps what they saw. An App restart during a Task has its own Story, [Finish work that is interrupted by a restart or an update](../../tests/stories/accounted-outcome-during-restart-or-update.story.md).

Before each fault, record the running containers, the networks and the firewall rules of the system Docker, and wait for a ready runtime target. Read the target with `POST /api/app/operations/nanohost.runtime-target` and the running service with `/usr/lib/openkit/nanohost inspect`.

| Fault | When | What must be true afterward |
|---|---|---|
| Kill the main process of `openkit-nanohost.service` with `SIGKILL` | A Sandbox Create has started and has no result | systemd ends every process of `openkit-nanohost.slice`. The service starts a new Runtime Epoch. |
| Restart the machine | A Task runs | The service starts only as its unit setting says. After the start there is a new Runtime Epoch, and the retained images are checked again before use. |
| Kill one process of the Epoch, for example its Docker daemon or Gateway | A Sandbox runs | The Host ends the whole Epoch and does not restart that one process. |

After each fault, all of these must also hold:

- No process, mount, network namespace or live root directory of the old Epoch is left.
- The Turn that was running has no invented success. Core reports it as interrupted, failed or unknown.
- The runtime target becomes ready again with a higher connection generation, and a new Task completes.
- The containers, networks and firewall rules of the system Docker are the same as before, except for what the restart of the machine itself renews.

## Cold Backup Of A Persistent Host

NanoCore backups exclude NanoHost runtime state because NanoHost owns its own host directories. Before taking an operator cold backup of a persistent enrolled host, stop `openkit-nanohost.service` so no epoch processes write while copying.

Keep only the non-rebuildable host state:

- `/var/lib/openkit/nanohost-work`: retained Worker working volumes.
- `/var/lib/openkit/nanohost-workspace-scan`: collection baselines.
- `/var/lib/openkit/nanohost-receipts`: `.store-identity.json` and retained execution receipts (`apps/nanohost/src/main.rs:461-470`, `apps/nanohost/src/exec_core/receipt_store.rs:845-920`).
- Non-secret `/etc/openkit/nanohost.env` and the configured TLS CA trust file (secrets stay in protected credential storage under `A-STO-31` and `A-POL-73`).

Exclude rebuildable runtime state and operational logs:

- `/var/lib/openkit/nanohost` and `/run/openkit/nanohost`: containerd snapshots and live runtime state rebuilt on start by `prepare_epoch_rebuild` and `EpochCoordinator::start` (`apps/nanohost/src/main.rs:348-489`).
- `/var/lib/openkit/nanohost-images`: cached Worker image store; after restoring a host without this directory, re-pull or re-import the configured Worker images (or re-run the host image provisioning step) before admitting new Turns until automatic missing-image re-fetch lands.
- `/var/lib/openkit/nanohost-recovery`, `/run/openkit/nanohost-recovery`, and host service logs.

On the NanoCore Data Root side, deployment backups preserve `server/quarantine/**`, `users/*/quarantine/**`, and `workspaces/*/quarantine/**`, while omitting earlier Workspace backups under `server/backups/workspaces/**` — including sealed damaged originals such as `server/backups/workspaces/<ws>/<id>/found.tar`. Keep any operator archive of earlier Workspace backups separately if long-term retention of those bundles is required.

## Retained Result

Retain the later two-cycle verifier's redacted result at:

```text
temp/state/nanohost/host-manifest/a1/result.json
```

The static assertion emits the exact profile, product commit, archive, machine identity and ordered-observation digests with its timestamp, hard verdict and separate resource recommendation. Keep the original archive beside the extraction so the checker can verify its identity; it never obtains another profile from the repository or network. The later real-use result identifies the profile digest and its separately retained instrument path/content digest. It records stage exits, readiness, teardown, and credential issue/removal booleans without credential values. The real-use verifier owns that result; these scripts do not create or prefill it.
