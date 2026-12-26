# Diagnostics

This directory shows a deployment administrator the state of the server. `diagnostics.app`, `diagnostics.setup`, and `diagnostics.security-posture` are the diagnostic operations; `@openkit/app-api-schemas` holds the shape of their answers.

- `diagnostics-operations.ts` answers all three operations. In server mode Core checks the administrator before it samples anything.
- `security-posture.ts` joins redacted observations from the owners of listeners, authentication, NanoHost transport tokens, Vault file modes, backups, runtime configuration, and release identity into one deterministic configuration posture report with explicit `unknownAreas` whenever an area cannot be read.
- `daily-posture-report.ts` runs the same posture evaluator once per UTC day and records one redacted Server Audit event (`action: 'diagnostics.security-posture'`, `resource: 'security-posture:YYYY-MM-DD'`) atomically in `core.sqlite`.
- `readiness.ts` says separately whether the services run, whether Core takes work, whether an update is configured, and whether a restart is safe now. It gives the last stored observation of the execution Host with its age and does not ask the Host. An observation from the future counts as unknown. `freshEmpty` means that the Host had nothing at that observation, not that the deployment is idle.
- `setup.ts` shows which configuration and which Agents are ready.
- `process-sample.ts` samples the process. It says nothing about the health of the machine.
- `release-identity.ts` is the single reader of `release-identity.json`, read once at process start (`readBootReleaseIdentity`) and handed on as an immutable fact across diagnostics, setup resolution, configuration file templates, and Turn capture without later Main-thread file reads (not at a Turn, not in diagnostics, and not at configuration reload). Without the file the identity is unknown (`source-build` Worker image). A build without a tag names its commit and no tag. A malformed core identity file stops startup with `invalid_release_identity`, while a missing or invalid `workerImage.reference` inside a valid identity file is recorded without preventing startup. Changing `release-identity.json` takes effect only after restarting NanoCore.
- `release-worker-image.ts` purely classifies the parsed release identity object into `source-build`, `pinned`, or `missing-in-release` with no filesystem access so fresh Agent templates receive the release image reference on first boot while existing operator files stay untouched.

Diagnostics only show; the owners of configuration, providers, authentication, Vault, storage, and readiness decide. An answer holds no host path and no secret.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/diagnostics src/bootstrap/readiness.test.ts src/bootstrap/core-start-and-stop.test.ts
```

Generate and check the OpenAPI document again when an answer changes its shape.
