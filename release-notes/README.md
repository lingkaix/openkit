# Release notes input

This directory holds the reviewed notes input for one product tag.

The candidate and tag workflows validate `release-notes/<tag>.md` through `scripts/release-notes.mjs` before candidate selection and image promotion.

When that file is missing, malformed, or still carries an unresolved `[DRAFT:` marker, validation fails before images or the GitHub Release are published.

Until publishing commit C, `v0.2.0-breaking-list.txt` is the draft breaking list and is not a release-notes input.

## File format

Name the file with the exact tag, such as `release-notes/v0.2.0-rc.13.md`.

Tags from `v0.2.0-rc.13` onward (including `v0.2.0` and all later releases) require three exact level-2 headings in order: `## Changes since the previous candidate`, `## Upgrade`, and `## Known issues`.

Historical tags up to `v0.2.0-rc.12` (along with `v0.1.*` and `v0.0.*`) retain the two-section grammar (`## Changes since the previous candidate` and `## Known issues`).

Each required heading has a non-empty body.

Another level-2 heading, a repeated heading, an out-of-order heading, an empty section, or an unresolved `[DRAFT:` marker makes the file malformed.

A level-1 or level-2 heading in any other form is rejected. That form is zero to three leading spaces, then one or two `#`, then a space, a tab, or the end of the line.

A setext underline is rejected. That form is zero to three leading spaces and then only `=` or only `-`.

A fence opener is rejected. That form is zero to three leading spaces and then three or more backticks or tildes.

A level-3 or deeper ATX heading inside a section stays allowed.

## Changes since the previous candidate

Write what changed since the previous candidate. On a stable release that retires or changes settled operations, keep `### Breaking operation changes` inside this section.

## Upgrade

Write the operator upgrade disposition and component replacement steps for this tag. When a release from `v0.2.0` onward declares an in-place forward migration in `release-notes/<tag>.manifest.json`, place `### In-place forward migration` with its pre-update cold Data Root backup and recovery limits inside this section.

## Known issues

Write the known issues for this tag.

The workflow copies the reviewed sections into the GitHub Release notes unchanged.
