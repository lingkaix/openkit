---
status: Accepted
id: a_host_is_heard_when_its_report_arrives
date: "2026-12-26"
level: L2
decider: engineer
ruling: "ENG-HOST-ALIVE-ON-ARRIVAL-1226, 2026-12-26 17:00Z: Core counts a Host as alive when its new authenticated report arrives, not when Core has stored it."
supersedes: nanohost_object_exchange (only the sentence that healthy accepted sync snapshots are the sole renewal signal for the 60-second H1 Host lease)
discussion: "Sprint RC8, unit host-outage; an independent consultant and the quality lead derived the same direction separately"
---

# A Host is heard when its report arrives

## Question

Core gives a Host up after 60 seconds without contact. Which event is the contact: the arrival of a report, or the moment in which Core has stored it?

## Options

- Keep the stored exchange as the contact. Rejected. In a Worker image pull the disk of Core was busy, four reports in a row were not stored in time, and Core gave up a Host that it had heard all the time. The Host ended its process, and the pull was lost.
- Keep the rule and wait longer than 60 seconds. Rejected. A longer pause of the disk has the same end, and a Host that is really gone is noticed later.
- Add a second signal, for example a heartbeat beside the exchange or the keep-alive of the connection. Rejected. A keep-alive proves only the transport, and a second signal can disagree with the first one.
- Count the arrival of a new, authenticated and healthy report, and let everything that needs a record still wait for it. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15, and RT-1. Whether a Host is there and what Core has recorded are two facts with two owners.

## Choice

The readiness owner in Core holds one clock. A report gives the Host its time again when it arrives on the current connection of its Epoch, is healthy, and is newer than every earlier report on that connection. Contact gives time and nothing else. A report that Core cannot store in time is answered as temporarily unavailable. When the time is over, the Host has no authority from that moment on, also when the store cannot take the loss yet, and no later report of the Epoch brings it back. The same process can come back only through a new connection, after the loss is stored.

## Premises

1. The Host counts each report up, so an older or repeated one is recognized without the store.
2. The Host keeps its session and its work after a temporary answer, and sends its full inventory again.
3. What the Host works on after such an answer was granted by a stored record. New work needs its own stored record, so it waits by itself.

## Effects

- `docs/core/lifecycle-contract.json`, rule P1 and edge H1 (`trigger`, `effects`): the renewing snapshot and the end of authority as chosen above.
- `docs/decisions/20261213-nanohost_object_exchange.md`, Choice: the named sentence no longer holds. Its other parts stay.
- `docs/core/nanohost-object-contract.json` keeps `leaseTtlMs`; no wire form and no stored form changes.

## Reasoning

The time limit exists to notice a Host that is gone. A slow disk of Core says nothing about that. The protection of the work does not come from the clock: it comes from the records, and those are still required for each grant, settlement and release. References with the same split are the Kubernetes node Lease, which is apart from the stored node status, and the session of a ZooKeeper client, which each request renews when it arrives.
