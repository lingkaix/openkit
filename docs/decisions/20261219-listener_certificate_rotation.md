---
status: Accepted
id: listener_certificate_rotation
date: "2026-12-19"
level: L1
decider: primary (SUPERVISOR)
ruling: CONFIG-HOT-RELOAD-1219, item 2, applying the engineer's 2026-11-18 running configuration ruling
discussion: "Issue #896, TLS rotation on unchanged listeners; SUPERVISOR clarification 2026-12-19"
supersedes: none
---

# Rotate a certificate without restarting NanoCore

## Question

Can an operator replace the certificate and key at the launch-selected paths without interrupting existing connections or running Turns?

## Options

1. Keep comparing with boot and require a process restart. Rejected: Node can replace the secure context on an existing server.
2. Bind replacement listeners. Rejected: the topology has not changed, and parallel listeners would add socket ownership and drain work.
3. Publish the validated pair on the existing servers at the runtime snapshot boundary.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8, D-P13 and D-P15.

## Choice

Option 3. The existing TLS read and validation owner stages the pair. The existing configuration manager controls publication. The check-only case without a switchable listener retains restart reporting.

## Premises

TLS-1: Node's HTTPS and secure HTTP/2 servers support synchronous setSecureContext without replacing negotiated connections. TLS-2: Both listeners use the same launch-selected source. The existing native-listener-tls.test.ts exercises new handshakes on both protocols; its probe has no listener mutation capability.

## Effects

The contract in apps/nanocore/src/certificate-rotation.test.ts replaces the unconditional restart for changed valid same-path material in the archived NanoCore configuration identity contract, line 60, for switchable listeners. The runtime.validate and runtime.reload plan member server.tlsMaterial reports the change as applied for such listeners. Launch selectors, binds, transport identity and topology are unchanged.

## Reasoning

Only the validated candidate needs to cross the synchronous publication boundary. Restoring the serving pair on an installation failure prevents a mixed generation from accepting a new connection. The public certificate generation and expiration follow the installed pair, not the last file read.
