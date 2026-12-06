# Work Routing

How to decide who handles what.

## Routing Table

| Work Type | Route To | Examples |
|-----------|----------|----------|
| Foundation, platform, and diary engine | Mise | W0 Docker image and CI, OpenAPI and fixtures, W2 SQLite migrations and diary API, nutrition math, transactional confirmation, W6 deployment operations |
| Identity and account privacy | Key Lime | W1 email codes, session cookies, ownership checks, revocation, account deletion |
| UI/UX and interaction design | Garnish | Fluent 2 design patterns, responsive layouts, portion editing, uncertainty and confirmation flows |
| Expo client implementation | Skillet | W0 screen shells, W3 guest and manual diary, W5 photo and chat review, client accessibility |
| Local photo and chat inference | Portion Scout | W4 Ollama qualification, image validation, provider schema and typed edit proposals |
| Quality and release verification | Proof | Rice-only correction fixture, browser acceptance, stale writes and retries, W6 restore and estimate-quality evidence |

Routing identifies an owner; it does not authorize work. The product stays
paused until the owner explicitly starts it.

## Issue Routing

| Label | Action | Who |
|-------|--------|-----|
| `squad` | Triage: analyze issue, assign `squad:{member}` label | Mise |
| `squad:{name}` | Pick up issue and complete the work | Named member |

### How Issue Assignment Works

1. When a GitHub issue gets the `squad` label, **Mise** triages it — analyzing content, assigning the right `squad:{member}` label, and commenting with triage notes.
2. When a `squad:{member}` label is applied, that member picks up the issue in their next session.
3. Members can reassign by removing their label and adding another member's label.
4. The `squad` label is the "inbox" — untriaged issues waiting for Mise's review.

## Rules

1. Route each approved deliverable to one accountable specialist. Add a contributor or reviewer only for a concrete need.
2. Quick facts go directly to the coordinator. Unmatched work and ownership disputes go to Mise.
3. Keep the delivery gates: W0 first, then W1 and W2 can progress in parallel. Ship the manual diary before starting W4 and W5.
4. Route accepted decisions to Scribe for merging; Ralph stays idle until work monitoring is explicitly requested.
