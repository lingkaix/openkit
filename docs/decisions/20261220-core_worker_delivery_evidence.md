---
status: Accepted
id: core_worker_delivery_evidence
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-DOCS-REF-REFRESH-1220 under SUP-WORKER-DELIVERY-1220
discussion: "Core scope sprint, separate correction to the Worker delivery observation on 20 December 2026"
supersedes: none
---

# Correct the Worker Delivery Observation

## Question

What evidence does Core use to record delivery of a Worker outcome?

## Options

- Keep the old observation about submission. That would describe the behavior before the Worker delivery change.
- Describe the verified consumption of the input selected for the original Turn.

## Criteria

Engineering Doctrine D-P6 and D-P13 distinguish the owner of a promise from evidence of its implementation.

## Choice

Correct the observation and cite the two functions that establish delivery.

## Premises

A-1. Execution reads the committed disposition for the original attempt and Turn. History compares the selected input with the frozen batch before it issues a delivery command. The [Worker delivery ports decision](20261220-worker_delivery_ports.md#effects) describes this split.

## Effects

- [Protocol A-PRT-67](../core/protocol.md#delivery) cites the receiver finding and the check of the frozen input. Only the current behavior sentence and its references change.

## Reasoning

A Worker can accept a submission while processing remains unproved. The recorded consumption and matching input establish which batch the Worker processed.
