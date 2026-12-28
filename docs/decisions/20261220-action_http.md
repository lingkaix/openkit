---
status: Superseded
id: action_http
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-REGISTRY-DESIGN-V2-1219, sections 4 and 9, ENG-DESIGN-ANSWERS-1219"
supersedes: none
superseded-by: single_http_openapi_connector
---

# Bind the signed request to the admitted connector read

## Question

How can the Gateway send the exact bytes that it signs and release only the business fields that the caller may read?

## Options

Separate request builders for staging and execution could disagree about account fields or response envelopes. A configurable signing language could allow a package to choose its credential sink. Forwarding a vendor response without projection could disclose private fields and internal errors.

## Criteria

[Mediation](../core/mediation.md#capability-mediation-boundary) and engineering doctrine D-P6 and D-P15 require one owner of the external boundary and controlled credential use.

## Choice

The compiler and Gateway share the endpoint classification. The Gateway prepares the body and target facts from the pinned mapping before credential injection. One private exchange consumes the plan. The adapter verifies business success, scans for echoes, projects the approved fields and rechecks current access before release.

## Premises

1. The five admitted endpoints are reviewed reads. Report requests take the group from the header.
2. The merchant account supplies the authorized shops. The Action caller cannot choose an account or network destination.

## Effects

- The module map assigns `apps/nanocore/src/runtime/action-http.ts` to Gateway. The file adds no cross-module port.
- The connector compiler uses the exact endpoint classification for its existing shape checks. Retained declarations, selection and the public operation inventory are unchanged.
- Synthetic Gateway tests cover the signed body, regional destinations, current shop restrictions and response handling. Live dispatch remains closed pending grant and transport integration.

## Reasoning

The existing MCP Gateway bounds response bytes and refuses redirects and credential echoes. These same checks apply before disclosure of connector data. That external service additionally requires a fixed signature, trace correlation and endpoint-specific projection.

Superseded under SUP-NO-VENDOR-IN-CORE-1228 and ENG-CLEAN-MIGRATION-020-1228 by `single_http_openapi_connector`.
