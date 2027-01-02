# OpenShell Release Inputs

`release.json` identifies the supported official release and the exact external Gateway, Supervisor, and redistributed license inputs. Cargo owns the compiled SDK dependency. Packaging and NanoHost consume these identities directly.

`transport-assumptions.json` records the three stock holding points used by the transport memory argument: the ForwardTcp response queue, both relay queues, and the Gateway pairing buffer. Queue capacities and chunk sizes belong together; a maximum chunk size alone does not bound queued bytes. Active frames, other transport holding, and process RSS are outside these entries. The focused test checks `sourceCommit` agreement with `release.json`, rejects stale release identity, and verifies finite queue contribution arithmetic. It does not prove live memory bounds or replace independent source review and live qualification.

From the repository root, check this evidence with:

```bash
node --test tests/nanohost-transport-assumptions.test.mjs
```

Follow [OpenShell Upgrade](../../../docs/cookbooks/openshell-upgrade.md) for candidate preparation, the complete fast checks, opt-in stock transport checks, failure diagnosis, and adoption criteria. Do not add copied protobufs, raw Git objects, SDK compile probes, upstream history, or a separate API inventory here.
