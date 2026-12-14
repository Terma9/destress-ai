# Money layer: progress log

Branch `money-layer`, started 2026-12-14 from `main` (0f722b2). Local only: nothing was pushed, deployed or run against the remote Supabase project.

> **Summary for the morning:** written last, see the end of the night. Until then this file is the running log.

## Status

| # | Item | Status |
|---|---|---|
| 1 | Cap every AI call | done (code, 21 unit tests, decision 23); caps get re-checked against the measured reasoning tokens in item 3 |
| 2 | Record the real cost of every AI call | done (migration, `metered()`, 9 unit tests, 59 checks in `npm run test:cost-log`, decisions 24-27) |
| 3 | Cost report from the demo data | not started |
| 4 | Budget instead of the call counter | not started |
| 5 | Subscriptions via RevenueCat | not started |
| 6 | Daily reconciliation | not started |
| 7 | Owner statistics | not started |
| 8 | Refund protection (Apple CONSUMPTION_REQUEST) | not started |
| 9 | Cost anomaly alerts and forecast | not started |
| 10 | Cost vs quality of reasoning effort | not started |

## Decisions taken alone (all reversible)

Product and architecture decisions are recorded in [decisions.md](decisions.md) (23 onwards). This list is the smaller, practical ones.

1. **Git identity.** This Windows account had no git name or email, so commits would have failed. I set a repo-local identity (not global) equal to the author of the existing commits on `main`. Undo: `git config --local --unset user.name` and `user.email`.
2. **`supabase/config.toml`: `enable_anonymous_sign_ins = true`.** The local stack had it off, but the app and every existing test sign in anonymously (the remote project has it on). It only affects the local stack, unless someone runs `supabase config push`.
3. **Deno for unit tests** comes from the official `deno` npm package as a dev dependency (`npm run test:unit`), because Deno isn't installed on this machine. Tests run with `--no-lock`, so no `deno.lock` appears in the repo.
4. **Docker Desktop** wasn't running; I started it. A container from another project (`knowledge-center-dev-docling-serve-1`) is running on this machine; I left it alone.

## Open questions for the owner

(filled in during the night)

## Spending log (OpenAI, cap $3.00, stop at about $2.50)

(filled in from the cost log once it exists)
