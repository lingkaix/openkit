// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  deriveStoryEnvelope,
  parseStoryAnchors,
  parseStoryDocument,
  validateStoryBodySections,
  validateStoryMetadata,
} from '../scripts/lib/story-metadata.mjs';

const validStory = `---
id: fixture-story
kind: story
owner: test-author
level: L1
enforced_by: []
premises: []
status: active
title: Fixture story
persona: evaluator
entrypoint: cli
default_tool: shell
timeout_seconds: 0
requires_real_provider: false
requires_real_codex: false
anchors:
  - C-W9
  - legacy:docs/specs/20260529-l6_story_acceptance.md
  - unresolved:docs/core/vault.md
---

# Fixture

## Intent
One outcome.

## Starting World
A workspace exists.

## Outcome Predicates
The outcome is visible.

## Perturbations
None.

## Integrity Invariants
Records stay readable.

## Failure Triage Notes
Use the lowest layer.
`;

describe('story metadata YAML reader', () => {
  it('parses the closed envelope and derives traces only from exact anchor IDs', () => {
    const story = parseStoryDocument(validStory, 'fixture.story.md');
    validateStoryMetadata(story.metadata, 'fixture.story.md');
    assert.deepEqual(parseStoryAnchors(story.metadata, 'fixture.story.md'), [
      'C-W9',
      'legacy:docs/specs/20260529-l6_story_acceptance.md',
      'unresolved:docs/core/vault.md',
    ]);
    assert.deepEqual(deriveStoryEnvelope(story.metadata).traces, ['C-W9']);
    assert.match(story.body, /One outcome\./u);
  });

  it('rejects unknown fields, including the retired contracts key', () => {
    const story = parseStoryDocument(
      validStory.replace('anchors:', 'contracts: x\nanchors:'),
      'fixture.story.md'
    );
    assert.throws(() => validateStoryMetadata(story.metadata, 'fixture.story.md'), /contracts/u);
  });

  it('accepts zero timeout and rejects fractional timeout', () => {
    const story = parseStoryDocument(
      validStory.replace('timeout_seconds: 0', 'timeout_seconds: 1.5'),
      'fixture.story.md'
    );
    assert.throws(
      () => validateStoryMetadata(story.metadata, 'fixture.story.md'),
      /timeout_seconds/u
    );
  });

  it('rejects malformed anchor entries before graph filtering', () => {
    const story = parseStoryDocument(
      validStory.replace('  - C-W9\n', '  - C-\n'),
      'fixture.story.md'
    );
    assert.throws(() => parseStoryAnchors(story.metadata, 'fixture.story.md'), /anchors entry/u);
  });

  it('keeps the owned body section validation', () => {
    const story = parseStoryDocument(validStory, 'fixture.story.md');
    assert.doesNotThrow(() => validateStoryBodySections(story.body, 'fixture.story.md'));
    assert.throws(
      () =>
        validateStoryBodySections(
          story.body.replace('## Perturbations', '## Steps'),
          'fixture.story.md'
        ),
      /unknown section/u
    );
  });
});
