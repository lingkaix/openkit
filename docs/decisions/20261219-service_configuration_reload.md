---
status: Accepted
id: service_configuration_reload
date: "2026-12-19"
level: L1
decider: primary (configuration program owner)
ruling: ENG-PRO-SCOPE-1219 and the engineer's 2026-11-18 running configuration ruling
discussion: "Issue #895 and CONFIG-HOT-RELOAD-1219, 2026-12-19"
supersedes: none
---

# Apply service configuration to later admissions

## Question

Can the operator move a Vault unlock source, change a Discord identity or select an App-update target without restarting unrelated work?

## Options

1. Restart the process. Rejected: none of these edits replaces a listener or changes the Data Root.
2. Read the newest target at every effect. Rejected: one interaction can cross a signer change and a confirmed update can reach a different host.
3. Publish through RuntimeConfigManager and keep the service inputs admitted for each operation.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8, D-P13 and D-P15.

## Choice

Option 3. The Vault owner authenticates the proposed protected file against its existing header without initializing a store or changing lock state. Removing the only configured source fails that proof and leaves the published path intact. The Discord entry keeps the matched verifier and handler for one request, and subsequent sends receive the published transport. An App-update preparation captures the transport before its first wait. Its receipt continues to use that transport for start and status in this process.

## Premises

SR-1: Vault unlock already reads the installed snapshot and clears temporary key bytes. SR-2: The signed route and notification service already own interaction and delivery admission. SR-3: The host helper owns receipts and a request ID alone does not specify a remote target. The existing test transports and signed ingress fixtures provide the service boundaries without real host effects.

## Effects

The runtime.validate and runtime.reload plans for channels, appUpdate and vault.encryptedFile.keyFilePath reflect the service handover. The owner tests in apps/nanocore/src/policy-preservation-routes.test.ts, apps/nanocore/src/app-update/app-update-routes.test.ts and apps/nanocore/src/vault-unlock-source-reload.test.ts cover the activation and refusal conditions. The boot-only Vault case in apps/nanocore/src/config/runtime-config.test.ts remains. No receipt format, credential source format, authentication or listener topology changes.

## Reasoning

The existing snapshot boundary is sufficient for later reads. An in-process receipt binding is necessary because the helper returns the request ID after an asynchronous external effect. It is not a second receipt store or evidence of a successful update.
