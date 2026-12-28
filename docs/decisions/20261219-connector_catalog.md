---
status: Superseded
id: connector_catalog
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-DESIGN-FORMAT-1219, ENG-DESIGN-ANSWERS-1219, ENG-CONNECTOR-KINDS-1219
discussion: "Engineer and SUPERVISOR, ACTION-REGISTRY-DESIGN-V2-1219, sections 1, 2 and 4, unit U3"
supersedes: none
superseded-by: single_http_openapi_connector
---

# Retain HTTP connector versions in the scoped catalog

## Question

How can an administrator replace a reviewed HTTP mapping without changing the identity of an admitted call or deploying new routes?

## Options

A separate registry would split selection across two publishers. Overwriting a mapping in place would discard the meaning of a pending call. Generating one operation per installed member would make the static client and handler tables depend on deployment data.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15 require retained data continuity, one owner for selection and explicit authorization at the effect boundary.

## Choice

The engineer approved additive retained definitions and grant references. The existing scoped catalog keeps immutable declarations and publishes a selection and Connection together. The fixed Action operations address an exact member with a tagged key, version and binding revision.

## Premises

1. The scoped resource catalog already has a single writer and a revision check. Existing Light App versions demonstrate retained inline content and digest verification.
2. The five reviewed external-service operations are reads. The merchant account determines the available shops. A declaration supplies no account authority.

## Effects

- The Config Schema package adds the optional resource catalog member `connectors` with `entries`, `versions` and the entry's scoped `binding`. The browser-safe Action declaration defines the closed mapping and Connection formats.
- The App API operation definitions, operation stability inventory and generated projections add `administration.connector-stage`, `administration.connector-inspect`, `administration.connector-select`, `administration.connector-disable`, `administration.connector-remove`, `action.search`, `action.describe`, `action.read` and `action.call`.
- The command request and standalone Audit codecs admit the four connector mutations and a `catalog_connector` receipt pointer in the existing Server or Workspace partition.
- The module map assigns the Action compiler and operation view to Gateway port P168, exposes Supply's scoped connector catalog at P169 and adds the closed connector command names to Database port P74. Dependency directions stay unchanged.

## Reasoning

Staging preserves the previous selection. A source change keeps unchanged binding authority stable, while withdrawal or changed authority invalidates pending use. The existing Server MCP command path supplies pre-effect evidence and receipt replay. The generic routers remain closed to execution pending Action Policy and Gateway admission.

Superseded under SUP-NO-VENDOR-IN-CORE-1228 and ENG-CLEAN-MIGRATION-020-1228 by `single_http_openapi_connector`.
