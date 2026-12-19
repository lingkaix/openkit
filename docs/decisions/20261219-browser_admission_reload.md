---
status: Accepted
id: browser_admission_reload
date: "2026-12-19"
level: L1
decider: primary
ruling: "Engineer live configuration ruling 2026-11-18, ENG-PRO-SCOPE-1219"
discussion: "Identity and authorization program, issue #894"
supersedes: none
---

# Apply Browser Admission Policy at Request Entry

## Question

Which authentication settings can change while the App continues serving requests?

## Options

1. Hold the entire Server and authentication configuration until restart. Rejected because the listener can continue serving while request policy changes.
2. Read each setting when the SDK needs it. Rejected because a request can cross a reload while its body arrives.
3. Bind policy at admission and keep rate limits across publications. Chosen.

## Criteria

Engineering Doctrine D-P6 gives runtime configuration one publication owner. D-P15 requires consistent authority checks and continued protection against repeated sign-in failures.

## Choice

The App admits browser requests and SDK calls against one published configuration. A new public origin can change SDK URL and cookie settings for future requests. The explicit deployment URL takes precedence. Existing limiter history survives the transition.

## Premises

A-1. Runtime configuration publishes only validated candidates and retains pending bind changes.

A-2. Better Auth derives URL and cookie settings at construction and shares its process source limiter across handlers.

## Effects

- NanoCore authentication consumes signup, trusted proxy hops, browser origins and the public URL from the currently published configuration. Strict reload rejects a mixed listener and admission change. Safe reload applies these four settings while holding listener changes for restart.
- App CORS retains the public App origin and Better Auth retains the resolved authentication origin. Both use the configured origins admitted at request entry. The bootstrap requirement still applies before signup.

## Reasoning

Retaining the admitted policy lets an ongoing request finish under its original decision without delaying publication or changing the meaning of later requests.
