---
status: Accepted
id: channel_program_address
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "Channel design, tenth version, sections 13.2, 13.3 and 13.6 and ENG-SIGNOFF-VAULT-CHANNEL-1225, C2"
discussion: "Channel design, sections 9 and 13; sprint-connect Part A"
supersedes: none
---
# Use the Channel switch for the program address

## Question

Which entry admits the four methods of an independent connection program?

## Options

- Use the App operation entry. Rejected. That entry identifies a Core caller and couples the program to the App release.
- Serve a separate address without a switch. Rejected. Turning Channels off would still allow a program to collect messages.
- Serve one address in the Channel group with the connection's own key. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P8 and D-P15; A-COM-40, A-COM-43 and A-EVO-48.

## Choice

The address belongs to the same switch as Channel management. The connection key identifies a program, not the person who confirmed a Channel.

## Premises

1. The extension can verify a connection key before it reads the program request.
2. Core can check the switch again after a wait without giving the program a Core credential.

## Effects

- `packages/protocol/src/operations.ts`, `NON_API_EXPOSURE_METADATA['POST /api/channels/program']`: the `channel` owner and switch, with the connection key in the Bearer header.
- `apps/nanocore/src/contract/an-entry-that-is-turned-off-serves-nobody.test.ts`, the program entry: the correct key works only while the group is on. A person or a Core Token cannot substitute for this key.

## Reasoning

The existing OAuth exchange checks transport safety before handing a request to the owner of its proof. The program address uses the same separation, but its proof is the connection key and its response follows the Channel protocol.
