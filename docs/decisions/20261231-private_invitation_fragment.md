---
status: Accepted
id: private_invitation_fragment
date: "2026-12-31"
level: L1
decider: Engineer decision ENG-PRIVATE-INVITATION-FRAGMENT-1231
ruling: "The invitation code travels in the private fragment of the public setup page, and the page owns that code from the first moment it runs"
discussion: "This record replaces the separate-link delivery in docs/decisions/20261220-registration_invitation.md. The rest of that record stands, including one-time completion and the recipient choosing their own credentials. It does not adopt the rejected option of embedding the code in a URL the server receives."
supersedes: none
---

# The invitation code lives in the page fragment

## Question

How does a recipient receive a one-time invitation code and finish the account, without the code staying in the address or a previous lookup standing in for a different code?

## Options

- Keep delivering the private code in a file that is separate from the public setup link. The recipient copies the code by hand. That was the choice on 2026-12-20. It stays available, and it is no longer the only delivery.
- Put the code in a URL path or query that the browser sends to the server. Rejected on 2026-12-20, and rejected again. The server, logs, and an agent transcript could then see the code.
- Put the code after `#` on the public `/?register=1` page. The browser does not send the fragment. The page removes it before asking the server who is signed in, and the field is the only owner after that. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15. The code is a credential until it is consumed. A page must not show one account and submit another. A refusal names its own cause.

## Choice

1. **The private link is the public setup page with the code after `#`.** The command-line delivery writes that link beside the code in the invitation file. It returns the file path and the public page, and it does not print the code. The person can still type the code.
2. **The page removes the fragment at the first moment it runs.** Removal happens before the server answers, and also when a session is already present. A fragment that cannot be decoded is removed and does not throw. After removal, the field owns the code for the life of the page.
3. **The shown account belongs to the code now in the field.** While the lookup for that exact code has no answer, or the lookup failed, nothing on that form can be submitted. Looking up a code does not consume it.
4. **An open registration form does not send when registration is closed or cannot be read.** The one-time owner bootstrap path stays available in that case.
5. **A refusal says its own cause.** An address the server does not accept says: open OpenKit at its own address, or ask the administrator to check that address. Too many attempts, and a sign-in that has ended, say that. The sentence about the length of a display name is only for the name.
6. **Where a person chooses a Workspace, the choice shows the name and the id** through `workspaceOfferText`. A blank name shows the id. The settings navigation menu that chooses a Workspace is held by other work, so this change does not edit it.

## Premises

1. The fragment is not part of the request the browser sends. Removing it on entry keeps the code out of a later navigation and out of a signed-in address.
2. Sign-in and registration share one limiter process. The stored budget is keyed by the route, so one route does not spend the other's attempts.
3. A person changing their own profile writes the display name only. The length limit counts Unicode code points.
4. Ordinary sign-up uses the deployment's live sign-up owner. Owner bootstrap stays the separate one-time path.
5. `bootstrap.consume` in `scripts/operation-stability.json` changed from `sha256:8515946bcb21b7cb9d12aa17241ec570c640d4d1bdfeba82c41ff430e27cc781` to `sha256:8bb97efd03eb55d5bebf64875ce95ce67810907135262973ad7d16c1d502c67c`.

## Effects

- `apps/web/src/screens/account/SignInScreen.tsx` removes the fragment for every admission state and passes the captured code into the setup form. Closed or unreadable registration does not send the open sign-up form.
- `apps/web/src/screens/account/RegistrationForm.tsx` shows the account for the code in the field and withholds Finish until that lookup matches.
- `apps/web/src/screens/account/session.ts` gives an unaccepted browser origin its own sentence.
- Workspace choices in search, personal vault, configuration, restore, access recovery, channel pairing, channel workspace selection, and the search palette use `workspaceOfferText`.
- The two operator guides already describe opening the invitation link. They stay in this change.

## Reasoning

A link the person can open is easier than copying forty-three characters, and the fragment never becomes a server URL. The page takes the code off the address before any answer arrives, then refuses to finish setup until the visible account is the account for the code that will be sent. The same rule keeps a closed or unreadable registration from sending, and keeps each refusal on its own cause.
