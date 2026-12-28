---
status: Accepted
id: host_archive_presence
date: "2026-12-28"
level: L2
decider: "Supervisor for Host authority and delegated independent format reader for transport and retained representation"
ruling: "SUP-M4-IMAGE-PRESENCE-1228 (0eaa320a), M4 presence verdict 70f42633e825 under ENG-FORMAT-GRANT-020-1224"
discussion: "M4 presence comparison 72b8a3608b52, approved contract diff de448e37338b2c1c6ec0eb5ac36fccac95cdf71f894edeb19633083bb2e60c49"
supersedes: "Only the transport revision and closed image operation set in the object exchange and many Sandboxes decisions"
---

# Read the local archive on the selected Host before claiming work

## Question

How can Core find the Host that has a readable archive for the admitted Worker image without importing anything or moving work after an ambiguous failure?

## Options

- Use installed image inspection. The private Docker store can be empty while the archive is readable. An installed image can also outlive the archive.
- Try acquisition and switch Hosts on failure. An unreadable archive and a missing archive can produce the same failure. Acquisition can already have contacted the backend.
- Copy an inventory to Core. That creates another source of placement facts that can go stale across connections.
- Ask the candidate Host for one digest through the existing object exchange. The Host owns the store lock and the verification of the archive.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, D-P15 and RT-1, Host scheduling and off-loop execution, A-EVO-83 and A-FLT-95/96.

## Choice

The fourth option uses the scheduling class of image inspection and the archive verification used for imports. Verification for placement preserves damaged bytes. The answer applies to one request on one live connection. A confirmed local miss permits another candidate for an unpinned Turn. Acquisition and installed inspection still check their own results.

## Premises

1. The existing [object exchange](20261213-nanohost_object_exchange.md) carries a desired object and a session-bound inventory. A new connection can repeat an earlier observation.
2. A [transport revision](20261225-host_refusal_follows_the_transport_revision.md) identifies the closed message format. Earlier readers reject a new operation.
3. Forget removes an object from the active set. An exact lookup can still read its retained spec.

## Effects

- `packages/worker-protocol/src/nanohost-objects.ts` adds the presence variant to HostImageObjectSpecSchema and defines HostImagePresenceResultSchema. `apps/nanohost/src/contract/object_contract.rs` carries the matching spec, response and inspection scheduling class.
- `apps/nanocore/src/hosts/nanohost-transport-revision.json` and `docs/core/nanohost-object-contract.json` move the transport revision from 6 to 7 and the latter adds the image.presence deadline. The [many Sandboxes](20261226-nanohost_many_sandboxes_contract.md) limits and resource pools stay unchanged.
- `docs/core/retained-format-register.json` records the new image operation in Host desired objects (FORMAT-02). The first committed presence spec excludes earlier readers even before delivery and after Forget. The SQL marker and earlier records keep their meanings.

## Reasoning

The Host can prove a miss only while it can read the store. A successful observation can become stale before acquisition, so it gives no lasting right to an image. Matching software can read a root that contains the new spec. An earlier version needs its own verified backup from before the first write, with protected bindings and outstanding work accounted for. The format decision grants no rollout or rollback.
