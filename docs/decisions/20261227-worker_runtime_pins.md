---
status: Accepted
id: worker_runtime_pins
date: "2026-12-27"
level: L1
decider: SUPERVISOR
ruling: ENG-DEPS-PER-CYCLE, ENG-DEPS-RC7-1224, ENG-DEPS-LTS-1226
discussion: "DEPS-RC8 dependency brief and sprint-quality survey ruling, 2026-12-26 UTC"
supersedes: none
---

# Worker runtime versions for the dependency upgrade

## Question

Which native versions should Core admit with the updated Worker image?

## Options

- Keep the previous versions. This leaves the Worker behind the selected upstream releases and keeps two versions of Pi AI.
- Select the newest published versions immediately. Pi 1.12.0 and the ACP SDK 2.16.1 were less than three days old at selection.
- Move the image and the admission table together to the newest eligible versions that pass native qualification. This retains one exact pair per adapter.

## Criteria

Engineering Doctrine D-P6 assigns one owner to admission. D-P11 requires verifiable supply. D-P15 requires refusal before work on an unsupported pair.

## Choice

The selected versions are Codex 0.180.0, OpenCode 2.4.3 and Pi 1.11.0. The Agent Client Protocol (ACP) SDK moves to 2.16.0. DeepSeek stays disabled. The Worker contract ID, feature meanings and required fields stay unchanged.

## Premises

A-1. The Worker contract admits native versions independently of image build identity.

A-2. The selected runtimes need the same adapter features, including live steering for Codex and Pi. The qualification tests and image smoke checks decide whether the new pairs can ship.

## Effects

- `packages/worker-protocol/src/worker-contract.ts` changes the three `WORKER_SUPPORTED_ADAPTER_PAIRS[].nativeVersion` values.
- `containers/worker-runtimes/versions.json` records the matching runtime versions, Pi dependency versions and patch digests.
- `packages/codex-app-server-schema/metadata.json` records the new source version, schema checksums and dispositions of changes to consumed messages.

## Reasoning

OpenCode 2.4.3 preserves the selected tool listings and shell output limits that the adapter requires. Later versions changed how the shell truncates output, and 2.6.7 also omits selected tool signatures from the inline catalog.

The previous Codex and Pi upgrades coupled the native release with its schema or patch. The live Worker report now checks the native versions too. Updating the same table preserves the existing refusal path and avoids adding an alternative admission rule.
