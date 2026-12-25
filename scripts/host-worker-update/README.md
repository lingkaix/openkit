# Component Update Of A Deployment

These scripts update one deployment to a published release, from the machine of an administrator: first the App, then NanoHost, then the environment of the Workers. They use the operations that already exist for each part and add no other way in. [The release cookbook](../../docs/cookbooks/release.md) says when a release needs this. [The operations manual](../../skills/openkit-ops/references/nanocore-operations.en.md#replace-an-installed-nanohost-release) has the manual procedure, which you need when a host does not fit the conditions below.

## External Operator Command

Run the command from the reviewed checkout, with the pinned Node, installed dependencies and built packages. It has no default target, and it creates no login: it uses the administrator credential that is stored for the address, and your own SSH access with the normal check of the host key.

```sh
node scripts/host-worker-update/operator-cli.mjs --target "$UPDATE_TARGET" --params "$UPDATE_PARAMS" --deployment-record "$UPDATE_DEPLOYMENT" --grant "$UPDATE_GRANT" --artifacts "$UPDATE_ARTIFACTS" --evidence-dir "$UPDATE_EVIDENCE"
```

| Argument | Content |
|---|---|
| `--target` | The HTTPS origin of the deployment |
| `--params` | `{manifest, platform, grant, invocationReference, app, nanoHost, worker}`; see below |
| `--deployment-record` | The protected record that ties this deployment to its machine and its container. Only the SSH name `a1` is accepted. |
| `--grant` | The current permission for all three parts. It must itself say that the new App works with the old NanoHost. The release manifest alone permits nothing. |
| `--artifacts` | `{old, target}`: for each NanoHost archive its file, published checksum file, source checkout, tag, commit, platform and checksum |
| `--evidence-dir` | A directory that does not exist yet. Inputs are copied beside it, into `<directory>.inputs`. |

All paths are absolute. The input files belong to you, have the mode 0600, and are not links. A key that appears twice, or a file that changes during the run, stops the update.

In the parameters, `app` holds the expected current image, the checksum of the target helper, the reads that prove that data is still there, and the limits for waiting. `nanoHost` holds a new UUID for this replacement and the digest of the unit settings that were accepted last. `worker` holds the input for the preparation and a separate request ID for the activation. The scripts find the image names, the results of the earlier parts and the previous Host process themselves; you cannot give them.

## Before You Start

- The App update helper of the target release is installed on the host. This update never installs it.
- The host runs the standard systemd service of NanoHost on cgroup v2, with `/run` in memory, without drop-in files from elsewhere, without a waiting job, and without anything else that starts the service.
- No work runs. The scripts check this again before each interruption.

When one of these is not so, or cannot be read, the update stops before it interrupts the part concerned. The state of the NanoHost service is read only after the App has been updated, so check it yourself before you start. `components-result.json` in the evidence directory says which parts have passed.

## What It Guarantees

- **One part after the other.** A part starts only after the part before it has passed. The result names each part as passed, unknown or not run.
- **No second attempt.** After a lost answer, a time limit or an unknown result the update stops. It does not repeat a start, restore old files, or go on by itself later. A new run gets no rights from the evidence of an old one.
- **NanoHost starts once.** While the files are replaced, a guard on the disk keeps the service from starting, also after a restart of the machine. Old files that differ are kept beside the new ones. The guard is removed only after the new process has been measured and has connected again.
- **The host is measured.** Before and after the change the scripts ask the running NanoHost, with a fresh random number, for its process, files, unit settings and connection, and compare the answer with the verified archive and with what Core recorded. This trusts SSH and the host system; it is no proof against somebody who controls the host.
- **A Worker environment is new.** Activation needs another Host process than before and an empty one. It proves the configuration, and not that a Worker has done work or that old work can go on.

## After A Stop

Read the evidence directory first. Keep the request IDs of the App and the Worker, the guard, the note of the attempted start and the kept old files on the host. Then follow the manual procedure in the operations manual. The error text of the command never contains what the host or a Provider said; the name of the failed step is in the evidence.

The end of the local SSH process does not prove that the command on the host has ended.

## Files

- `operator-cli.mjs` reads the arguments, `operator-live.mjs` the private files. `operator-api.mjs`, `operator-transport.mjs` and `bounded-process.mjs` reach Core, the host and local tools, each with a limit on time and size and without a repeat.
- `update-components.mjs` holds the order. The App step is `scripts/release-update-app.mjs`; `update-nanohost.mjs` and `update-worker-environment.mjs` are the two others.
- `host-observation.mjs` measures the host and verifies an archive. Verifying installs the archive into an empty directory; after a failure, do not use that directory again.
- `operator-entry.py` starts on the host and runs `host-procedure.py`, which uses `nanohost-replacement.py` (keep the old files), `nanohost-systemd.py` (read whether everything has stopped) and `nanohost-maintenance.py` (the guard and the one start).

## Verification

```sh
node --test --test-concurrency=1 scripts/host-worker-update/*.test.mjs
```

The suite needs Linux, the pinned Node, the built App API schemas, and the Rust version of NanoHost with its crates already downloaded, because one test compiles and measures a real NanoHost process. It uses stand-ins for systemd, Core and SSH.

`pnpm test:nanohost-maintenance-live` checks the guard and the one start with a real, private systemd and cgroup v2, without root. It fails when a tool is missing. Neither suite proves an update of a real deployment.
