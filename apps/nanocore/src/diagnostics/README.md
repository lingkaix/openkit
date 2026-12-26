# Diagnostics

This directory shows a deployment administrator the state of the server. `diagnostics.app`, `diagnostics.setup`, and `diagnostics.security-posture` are the diagnostic operations; `@openkit/app-api-schemas` holds the shape of their answers.

- `diagnostics-operations.ts` answers all three operations. In server mode Core checks the administrator before it samples anything.
- `security-posture.ts` joins redacted observations from the owners of listeners, authentication, NanoHost transport tokens, Vault file modes, backups, runtime configuration, and release identity into one deterministic configuration posture report with explicit `unknownAreas` whenever an area cannot be read.
- `daily-posture-report.ts` runs the same posture evaluator once per UTC day and records one redacted Server Audit event (`action: 'diagnostics.security-posture'`, `resource: 'security-posture:YYYY-MM-DD'`) atomically in `core.sqlite`.
- `readiness.ts` says separately whether the services run, whether Core takes work, whether an update is configured, and whether a restart is safe now. It gives the last stored observation of the execution Host with its age and does not ask the Host. An observation from the future counts as unknown. `freshEmpty` means that the Host had nothing at that observation, not that the deployment is idle.
- `setup.ts` shows which configuration and which Agents are ready.
- `process-sample.ts` samples the process. It says nothing about the health of the machine.
- `release-identity.ts` reads the file with the identity of the release at the start. Without the file the identity is unknown. A build without a tag names its commit and no tag. A broken file stops the start with `invalid_release_identity`.
- `release-worker-image.ts` reads the digest-pinned Worker image reference from the same release identity file without schema dependencies so fresh Agent templates receive the release image reference on first boot while existing operator files stay untouched.

Diagnostics only show; the owners of configuration, providers, authentication, Vault, storage, and readiness decide. An answer holds no host path and no secret.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/diagnostics src/bootstrap/readiness.test.ts src/bootstrap/core-start-and-stop.test.ts
```

Generate and check the OpenAPI document again when an answer changes its shape.
