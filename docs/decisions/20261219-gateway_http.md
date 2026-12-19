---
status: Accepted
id: gateway_http
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-CONNECTOR-KINDS-1219, ENG-DESIGN-FORMAT-1219
---

# Keep Catalog MCP Servers Outside The Gateway Process

## Question

May an administrator, Workspace or plugin start a local MCP server from the Gateway?

## Options

Restricting only Server creation leaves Workspace, plugin and preview execution paths. Translating old declarations to HTTP would invent a destination for existing grants. Removing old records would destroy the operator's history.

## Criteria

Engineering doctrine D-P4 and D-P15 require retained data continuity and protection of the Core process boundary.

## Choice

The engineer chose HTTP for catalog connections. Operators can inspect inactive stdio versions and create a separate HTTP entry with explicit authority.

## Premises

The Gateway shares Core's process environment. A retained configuration or grant can outlive the transport that originally consumed it.

## Effects

- [Agent supply](../core/agent-supply.md#invariants) excludes stdio from effective supply and preserves local shadowing.
- [Mediation](../core/mediation.md#gateway-projection) restricts Gateway hosting and discovery.
- [Sandbox](../core/sandbox.md#boundary) distinguishes the Gateway from worker-owned configuration.
- The MCP create, stage, select, binding, preview and catalog read contracts distinguish active HTTP from retained stdio. Gateway session and Workspace capture owners lose the child process and its mutable file publisher. The retained data format stays unchanged.
- The operation stability snapshot and the v0.2.0 draft breaking list record the changed settled operations. The OpenAPI projection follows their schemas.

## Reasoning

One transport boundary covers new requests and calls prepared before retirement. Keeping inactive identities prevents a shared endpoint from acquiring authority through an apparent local absence.
