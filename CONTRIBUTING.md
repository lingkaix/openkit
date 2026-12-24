# Contributing Guide

Thank you for your interest in contributing. This document is the human-facing workflow guide for the repository.

## Table of Contents

- [Security Reports And Embargoes](#security-reports-and-embargoes)
- [Development Philosophy](#development-philosophy)
- [Engineering Standards (Source of Truth)](#engineering-standards-source-of-truth)
- [Development Workflow](#development-workflow)
- [Pull Request Process](#pull-request-process)
- [Code Review Guidelines](#code-review-guidelines)

## Security Reports And Embargoes

Report suspected vulnerabilities through [GitHub private vulnerability reporting](https://github.com/lingkaix/openkit/security/advisories/new), as [SECURITY.md](SECURITY.md) requires. Never open a public issue for a suspected vulnerability or paste credentials into any contribution. Until disclosure, commits, pull requests, branch names, issues, release notes, CI logs and public agent channels MUST use neutral fix wording. They MUST NOT describe the vulnerability or attack path. [Development Security](legacy:docs/specs/20261109-development_security.md#disclosure-process) owns intake and disclosure.

A pull request whose content was produced by an instance agent MUST receive one independent approving review before merge. The reviewer must be a maintainer, or an agent that did not contribute and runs outside the authoring instance. Bot approvals do not count. The reviewer reads the actual diff, including executed scripts, dependencies, build allowlists and publication-sensitive content. Maintainers MUST NOT bypass the ruleset to merge it. Managed instances hold Issues-only access in v0.1.0; later pull requests use a separate fork ([review gate](legacy:docs/specs/20261109-development_security.md#contributors-and-instance-pull-requests)).

## Development Philosophy

This project follows these core principles:

1. **AI-assisted development**: Maximize AI agent effectiveness with minimal errors, while keeping changes easy for engineers to review.
2. **Engineer ownership**: Engineers own the architecture, constraints, and final decisions.
3. **High cohesion, low coupling**: Each module should have a single, well-defined purpose.
4. **Readability first**: Prefer clear, boring, maintainable code over cleverness.

## Engineering Standards (Source of Truth)

The canonical engineering standards for this repository live in [AGENTS.md](./AGENTS.md).

Use that document for, by section and rule ID:
- **Reading and loading (`R`)** — role reading order (`R-1`, `R-2`), decision records (`R-3`), and local `README.md` and `AGENTS.md` requirements (`R-4`) ([`AGENTS.md`](./AGENTS.md))
- **Intent documents and authority (`H`)** — authority hierarchy (`H-1`), intent-document ownership (`H-2`), conflict escalation (`H-5`, `H-8`), and accepted-owner change authority (`H-6`) ([`AGENTS.md`](./AGENTS.md))
- **Working method, code quality, and verification (`W`, `Q`, `V`)** — local scope and first-principles/example rules (`W-4`, `W-11`, `W-12`), cohesive minimal implementation and public entry points (`Q-2`, `Q-3`, `Q-5`), expected-failure and contract-test verification (`V-3`, `V-5`, `V-9`), and proportional checks (`V-7`) ([`AGENTS.md`](./AGENTS.md))
- **Process and completion (`P`)** — write ownership (`P-2`), change levels (`P-5`, `P-6`), task types and structured briefs (`P-7`, `P-9`), same-change decision records (`P-12`), independent review (`P-18`), and direct-evidence completion (`P-28`, `P-29`) ([`AGENTS.md`](./AGENTS.md))
- **Language, writing, and documents (`T`, `DM`)** — English-only code and documentation (`T-1`), single-line paragraphs (`T-3`), consistent terminology (`T-5`), and the closed document model (`DM-1`, `DM-2`, `DM-8`, `DM-9`) ([`AGENTS.md`](./AGENTS.md))

The setup, scaffolding, and dependency obligations themselves are owned by `docs/toolchain.md` under `## Owns`, not by this document. Root `AGENTS.md` still owns when to load a cookbook or a local guide.

If this document and `AGENTS.md` disagree, treat `AGENTS.md` as the source of truth to avoid drift.

## Development Workflow

`a1` is a production host now. Do not run this fixture on it. The repository-owned host workflow for an explicitly authorized NanoHost fixture qualification still names that host:

```bash
pnpm host:provision a1
pnpm host:assert a1
pnpm host:nanohost:bring-up a1
pnpm host:teardown a1
```

These commands provision and tear down a qualification fixture; do not run them as preflight against a persistent deployment. Ordinary real-use acceptance follows [`docs/cookbooks/persistent-live-acceptance.md`](./docs/cookbooks/persistent-live-acceptance.md). This fixture lifecycle is separate from the release-installer test path. Use `pnpm test:nanohost-installer-live` for the isolated fixed-path installer regression; it binds every live path to a new temporary Bubblewrap fixture and does not start, stop, restart, or reload a service.

Follow [`docs/cookbooks/nanohost-real-use-host.md`](./docs/cookbooks/nanohost-real-use-host.md), keep credentials outside repository artifacts, and retain only the redacted result at `temp/state/nanohost/host-manifest/a1/result.json`.

### 1. Setup Development Environment

```bash
# Install toolchain, dependencies, and tracked git hooks
bash scripts/repo-init.sh

# Install the checksum-pinned workflow linter for native Linux checks
pnpm security:tools --all --directory "$HOME/.local/bin"

# Verify the repository baseline
pnpm verify
```

The chosen security-tool directory must be on `PATH` before checks run. The development image already contains these tools. `repo-init.sh` installs the pinned toolchain with mise and then checks that bare `node` and `pnpm` resolve to it. If it reports otherwise, follow the `PATH` instruction it prints before running anything else: every command below assumes bare `pnpm` is the pinned pnpm.

Docker is not required for ordinary checks. They run on this machine by default; a Worker Agent sandbox is also permitted. CI runs the same gates inside the `test-env` image, which is authoritative on disagreement. An explicit `OPENKIT_TEST_USE_IMAGE=1` invocation is a labelled second opinion and never a retry. The Test Execution Environment decision in [`docs/toolchain.md`](./docs/toolchain.md) owns this, including the short list of gates that stay on the host because they drive Docker themselves.

### 2. Create a New Feature

```bash
# Create a feature branch
git checkout -b feat/your-feature-name

# Write tests first
# ... edit test files ...
git add .
git commit -m "test: add tests for your-feature"

# Implement the feature
# ... edit implementation files ...
git add .
git commit -m "feat: implement your-feature"

# Run tests
pnpm test

# Run linting
pnpm lint
```

### 3. Execute A Consequential Agent Change

For multi-agent, cross-package, public-contract, durable-state, strict-effect, or long-running work, follow the process rules in [root `AGENTS.md`](./AGENTS.md) (section P). Keep governing intent and decisions in their owners, track active units in work state, predict the expected failure or observable change before a check or consequential action, and revise the method when evidence defeats its premise.

Compose independent roles in proportion to consequence, uncertainty, effect cost, and producer bias rather than following a fixed sequence. Before accepting work, inspect the actual diff, bytes, or named execution output; a producer report is not enough. Parallel dispatch must name write ownership, and the same repository path may have only one writer at a time.

### 4. Pre-Commit Checklist

Before committing, ensure:
- [ ] All functions/types/interfaces are documented
- [ ] Tests pass (`pnpm test`)
- [ ] Changed apps/packages keep `AGENTS.md` and `README.md` accurate
- [ ] Relevant cookbook guidance was followed for setup or operational work
- [ ] Commit message follows Conventional Commits format
- [ ] All text is in English
- [ ] No linter errors (`pnpm lint`)
- [ ] If the administrator CLI inputs changed, run `pnpm build:openkit` to check the tracked bundle. Regenerate intended changes with `pnpm bundle:openkit` and include them in the same commit.
- [ ] Code is formatted (`pnpm fmt`)

### 5. Local Validation Workflow

Git-hook setup (`lefthook.yml`), test layers, placement rules, and verification commands are owned by [`docs/cookbooks/testing-and-verification.md`](./docs/cookbooks/testing-and-verification.md) and [`docs/toolchain.md`](./docs/toolchain.md).

This document owns the commit syntax and allowed types. A commit subject is `<type>[optional scope]: <description>`, where type is one of `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`, or `chore`, and a `!` after the type or scope marks a breaking change. `scripts/check-commit-msg.sh` enforces this list and is its executable projection, not its owner: a type added there and not here is a defect.

Commit messages must omit `Co-authored-by:` and `Signed-off-by:` trailers, email addresses, and harness signature lines such as `Generated with` or `Made-with:`. This restriction applies to the subject and body.

- Hooks can be skipped with `git commit --no-verify`, but that should be rare and intentional.

### 6. Submit Changes

```bash
# Push your branch
git push origin feat/your-feature-name

# Create a pull request on GitHub/GitLab
# Ensure PR title follows Conventional Commits format
```

## Pull Request Process

### PR Title

Follow the same format as commit messages:
```
feat(scope): add new feature
fix(scope): resolve bug
```

### PR Description Template

```markdown
## Description
Brief description of the changes.

## Type of Change
- [ ] Bug fix (non-breaking change which fixes an issue)
- [ ] New feature (non-breaking change which adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to not work as expected)
- [ ] Documentation update

## Related Issues
Closes #123
Related to #456

## Testing
- [ ] Tests written before implementation
- [ ] All tests pass locally
- [ ] Added integration tests (if applicable)

## Checklist
- [ ] Code follows style guidelines
- [ ] Self-review completed
- [ ] Documentation updated
- [ ] Scope, entry predicates, exit predicates, and remaining findings have explicit dispositions for consequential work
- [ ] Risk-appropriate independent verification and final review completed
- [ ] No new warnings generated
- [ ] All functions/types documented
- [ ] Local `AGENTS.md` and `README.md` updated where needed
- [ ] Relevant cookbook guidance followed
```

### PR Review Process

1. **Automated checks**: See [`docs/cookbooks/testing-and-verification.md`](./docs/cookbooks/testing-and-verification.md#git-hooks-and-ci-gates) and `.github/workflows/ci.yml` for pull-request, `main`, manual dispatch, and release-tag CI gates
2. **Code review**: At least one independent approval is required; anyone who edits the artifact after reviewing it is an author for that revision and another independent review is required
3. **Address feedback**: Make requested changes
4. **Merge**: Squash and merge (or rebase, per project policy)

## Code Review Guidelines

### For Reviewers

Check for:

1. **Documentation**: Every public element is documented
2. **Tests**: Tests exist and were committed before implementation
3. **Commit format**: Follows Conventional Commits 1.0.0
4. **Local guides**: Each affected app/package keeps `AGENTS.md` and `README.md` current
5. **Cookbooks**: CI or setup work follows relevant cookbook guidance when present
6. **Cohesion**: Each file has a clear, single purpose
7. **Language**: All text is in English
8. **Security**: No vulnerabilities (SQL injection, XSS, etc.)
9. **Performance**: No obvious performance issues
10. **Error handling**: Proper error handling and logging
11. **Naming**: Clear, descriptive names for variables and functions
12. **Scope**: Every change maps to user intent and an accepted owner; adjacent improvements are not silently absorbed
13. **Evidence**: Claimed completion is supported by actual artifacts or named execution output, and any deciding oracle is fit for its subject

### For Authors

When receiving feedback:
- Respond to all comments
- Ask questions if feedback is unclear
- Make requested changes promptly
- Mark conversations as resolved after addressing
- Thank reviewers for their time
- Request renewed independent review after making production changes in response to review

## Common Patterns

### Feature Branches

- `feat/feature-name` - New features
- `fix/bug-description` - Bug fixes
- `docs/topic` - Documentation updates
- `refactor/component-name` - Refactoring
- `test/feature-name` - Test additions

### Dependency Management

When adding dependencies:

```bash
# Add to specific workspace package
pnpm --filter <package-name> add <dependency>

# Add to root workspace
pnpm add -w <dependency>

# Add as dev dependency
pnpm add -D <dependency>
```

`docs/toolchain.md` owns when a lockfile update is committed. The lockfiles that update are:
- `pnpm-lock.yaml`
- `go.sum`
- `Cargo.lock`
- `uv.lock` (Python)

### Documentation Updates

- Update README.md when adding features
- Update local `AGENTS.md` and `README.md` for affected apps/packages
- Follow the document rules in root `AGENTS.md` (section DM) before adding documentation
- Keep every durable rule complete in its owning governance, Core, structured-contract, or local-guide document; do not require historical evidence to interpret current behavior
- Put a new contract in its structured home, a contract test, or a Story under `tests/stories/`; put a proposal or plan in a pending Story or an issue; do not add specification or change-record files
- Keep run, review, and coordination evidence outside the repository except the append-only audit-record and release-notes evidence families
- Add examples in docs/ directory
- Add or update a cookbook in `docs/cookbooks/` when setup or operational guidance should become reusable
- Keep API documentation in sync with code

For local documentation roles:

- `AGENTS.md` is for agent-facing execution guidance
- `README.md` is for human-facing quick overview and usage

## Task Entry Index: Land A Branch

Use this repository-controlled reading order; it adds no rule.

1. Start with [AGENTS.md](AGENTS.md), this contribution guide, [Toolchain](docs/toolchain.md), and [Testing And Verification](docs/cookbooks/testing-and-verification.md).
2. When the branch touches NanoCore, read [NanoCore execution rules](apps/nanocore/AGENTS.md) and the nearest app or package guide before editing.
3. Use the pre-commit checklist, local validation workflow, pull-request checklist, and review rules in this guide as the execution projection; do not treat generated coordination state as repository authority.

## Questions?

If you have questions about these guidelines:

1. Check existing code for examples
2. Open an issue for clarification
3. Ask in pull request comments
4. Contact maintainers

## Resources

- [Conventional Commits](https://www.conventionalcommits.org/)
- [Test-Driven Development](https://martinfowler.com/bliki/TestDrivenDevelopment.html)
- [GoDoc](https://go.dev/doc/comment)
- [JSDoc](https://jsdoc.app/)
- [PEP 257](https://peps.python.org/pep-0257/)
- [RustDoc](https://doc.rust-lang.org/rustdoc/)

---

Thank you for contributing!
