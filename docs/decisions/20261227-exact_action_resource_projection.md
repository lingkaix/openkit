---
status: Accepted
id: exact_action_resource_projection
date: "2026-12-27"
level: L1
decider: LINE-M under the approved operation transition e3f342cf
ruling: ENG-SPC-RULES-1227, e3f342cf
discussion: "Exact external Action selectors in the shared Policy resource schema"
supersedes: none
---

# Record the shared Policy selector in the Thread access request contract

## Question

Does adding an exact external Action selector to Policy change what a Thread access request can authorize?

## Options

A second copy of the resource union for Thread requests would duplicate the Policy schema. Relaxing the Thread check would let a request address a resource other than the one under review.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, and Policy A-POL-75 and A-POL-102 apply.

## Choice

Record the schema change in the settled operation snapshot and its draft list, as for Policy groups in restrictions.

## Premises

The operation uses the same replacement document in the request and the response. The schema projection includes the resource union but does not express the check for a matching Thread boundary.

## Effects

- `scripts/operation-stability.json`: `workspace.resource-access-request.digest` changes from `sha256:bd2ebb3894ba6d52bf6b343451f15a2c47125ae1b1dd686a32c54f4975e999f4` to `sha256:0955708f00abc963b42f4105c77ae73f5abb9683e60dedfd4c0dc08c02e39696`.
- `release-notes/v0.2.0-breaking-list.txt` lists this transition only for that operation. `skills/openkit-ops/scripts/openkit` reflects the same shared schema.

## Reasoning

Removing only the new resource alternative from the six selectors on each side reproduces the previous digest. The operation still checks an active managed boundary and the exact Thread for every replacement statement.
