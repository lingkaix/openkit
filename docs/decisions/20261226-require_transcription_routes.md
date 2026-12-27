---
status: Accepted
id: require_transcription_routes
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-DROP-OLD-NOW-1226, 2026-12-26. QUALITY-LEAD confirmed the scope of the Gateway reader and editor on 2026-12-26."
discussion: "Review of the transcription writers and the Gateway file used by the App image tests, 2026-12-26"
supersedes: "20261225-gateway_route_layers choice 3 only where it kept the single-member transcription input unchanged"
---

# Require an ordered list of transcription routes

## Question

Which transcription values can the Gateway and its editor read from an authored file?

## Options

- Wrap a bare Provider member in a list. Rejected because no current writer emits that form.
- Open an empty draft whenever the route list is missing. Rejected because saving the draft would erase a setting that the editor could not read.
- Accept an omitted setting or the ordered route list written by the editor. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5 and D-P13. Contract Evolution A-EVO-18.

## Choice

The Gateway uses its existing transcription schema directly. The editor offers a new empty draft only for an absent setting. A malformed source stays available for inspection without a save action.

## Premises

1. The editor writes an ordered list even for one route and removes the setting when the user clears the list.
2. A person can supply a file by hand. A missing required list must identify the field.

## Effects

- `GatewayConfigSchema.transcription` in `packages/config-schema/src/gateway.ts` accepts the optional `GatewayTranscriptionSchema` without conversion. The concrete member schema, speech failover and the chat routing feature stay unchanged.
- `GatewayEditor` in `GatewayConfiguration.tsx` uses its invalid source state if a present transcription value lacks a route list.
- The App image browser fixture in `scripts/docker/e2e-app.sh` declares the existing Gateway routing feature. The schema and runtime fixtures use route lists.

## Reasoning

The same Gateway editor already stops when an authored chat model is missing. Reusing that error path prevents an unreadable value from becoming an editable replacement. The schema reports the missing field through ordinary file validation.
