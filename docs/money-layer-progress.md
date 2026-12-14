# Money layer: progress log

Branch `money-layer`, started 2026-12-14 from `main` (0f722b2). Local only: nothing was pushed, deployed or run against the remote Supabase project.

## Summary for the morning

All ten items of the brief are done on the local stack, with tests and documentation: 14 commits on `money-layer`, 8 new migrations, 3 new Edge Functions, 142 unit tests and 347 checks against the local stack, all passing after a full rebuild of the local database. At the end I had two independent reviews run on the finished branch and fixed what they found (see "The review at the end" below). Nothing was pushed, deployed or run against the hosted project. OpenAI spending for the night: **$2.02** of the $3.00 cap.

Start with [money-layer.md](money-layer.md); for talking about it, [money-layer-interview-notes.md](money-layer-interview-notes.md).

**Three things to review first**

1. **The budget numbers are a product decision I made for you.** Free users get €1.00 of AI a month, subscribers €3.00; from 50 % (free) or 80 % (subscribers) the cheaper model answers, at 200 % the user is paused; all users together €25 a day. They are rows in `billing_plans` and `billing_settings`, derived in [cost-report.md](cost-report.md) section 4. The usage profiles behind them are my guesses, and the cheaper model's quality was not evaluated (open questions 2–4).
2. **The request path: `_shared/billing/meter.ts` and the migration `20261214020000_ai_budget.sql`.** This is the only part every user request passes through. It fails closed: if the budget can't be checked, the AI answers with an error. When you deploy, push the migrations and the functions together; in between, AI requests are refused (money-layer.md, section 9).
3. **What only ever met fixtures.** RevenueCat, Apple and the reconciliation were built from the official documentation and tested against local fakes. There is no RevenueCat project, no SDK or paywall in the app, no consent screen for refund data, no OpenAI Admin key, and the daily job is not scheduled. The go-live list is in money-layer.md, section 9; the open questions are below.

**Key numbers from the cost report** (measured with live calls unless marked)

| | |
|---|---|
| Short check-in | $0.077 |
| Long check-in | $0.139 |
| Weekly Insights, one run | $0.085 |
| Typical user per month (assumed usage) | $2.23 (€2.06) |
| Heavy user per month (assumed usage) | $5.37 (€4.96) |
| What arrives of €4.99 / €7.99 / €9.99 (assumed: 19 % VAT, 15 % commission) | €3.56 / €5.71 / €7.14 |
| Share of the cost that is input tokens | 49 % |
| Saving from low reasoning effort | 18 % overall; 29 % on the check-in extraction, with the same 51 of 51 rule checks passed ([effort-report.md](effort-report.md)) |
| Cost of the cheaper model (gpt-5.4-mini) | 11 % of gpt-5.5 |
| What the old limit of 80 calls a day allowed | $24 a month of ordinary chatting (assumed) |

**The review at the end**

Two fresh reviewers read the finished branch without my notes, one the budget path, one the webhooks. They found real holes, all in code whose tests passed. Fixed, each with a test that fails without the fix (migration `20261214080000_review_fixes.sql`, decisions 38 and 39):

- **A request could cost more than the budget reserved for it.** Part of every prompt is stored text the user can write (the profile's "memory"). Someone could store a megabyte there and send parallel requests: about $30 against a limit of $2.16. Now the prompt's size is checked before every call against what was reserved; a larger one is not sent (HTTP 413 with a message). Side effect: a chat request now reserves about 21 cents instead of 9 while it runs.
- **A model without a price row never counted against any budget.** Now it is charged at the highest current price; the log still says "unknown cost". And "gpt-5.5-pro" is no longer priced like "gpt-5.5".
- **The Apple signature check accepted any certificate under Apple's root.** Now it requires the markers Apple puts on its App Store signing certificates, a chain of exactly three, and our bundle id (`APPLE_BUNDLE_ID` is now mandatory). The function's answer no longer says whether an account exists or consented.
- Smaller: a refund request is matched to the account RevenueCat booked the purchase on before the id the app attached; sandbox one-time purchases no longer count in production; the daily job re-reads subscriptions that ran out without an event (a comment had promised this, the code hadn't done it); webhook bodies are size-limited while reading and strangers are refused before their body is read; the cost log refuses TRUNCATE; a budget release is not sent twice after a timeout; the counter repair takes a lock.

Found and **not** fixed, documented in money-layer.md section 10: a reservation that is never released (crashed function) stays on the global day counter until midnight UTC instead of 15 minutes. It errs on the safe side and is one request's estimate each; a proper fix is a reservation table, which the design decided against.

**Not as expected**

- The local test stack drops a connection now and then when a suite sends 100+ requests at once. The test helpers now retry such a request once. If a suite still stops with `fetch failed`, run it again.

- Four of the app's six original end-to-end suites were already out of date on `main` and still fail on those checks (open question 10). Nothing the money layer touches is involved; `test:rls` and `test:checkin` pass.
- The local stack is left running with the fakes (`npm run mocks`) and the functions on the fakes. The local database holds a simulated month (`npm run seed:stats-demo`), so `npm run stats -- --month 2026-12` shows something. Stop everything with `npx supabase stop`.

## Status

| # | Item | Status |
|---|---|---|
| 1 | Cap every AI call | done (code, 21 unit tests, decision 23); caps get re-checked against the measured reasoning tokens in item 3 |
| 2 | Record the real cost of every AI call | done (migration, `metered()`, 9 unit tests, 63 checks in `npm run test:cost-log`, decisions 24-27) |
| 3 | Cost report from the demo data | done: [cost-report.md](cost-report.md), generated by `npm run report:cost` from three live replays (`npm run replay`): current settings, low reasoning effort, cheaper model |
| 4 | Budget instead of the call counter | done (migration, `metered()` admits and releases, cheaper model near the budget, 80 checks in `npm run test:budget` incl. concurrency, 17 more unit tests, decisions 28–29) |
| 5 | Subscriptions via RevenueCat | done on the server (migration, Edge Function `revenuecat-webhook`, 27 unit tests, 61 checks in `npm run test:entitlements`, decisions 30–32). Fixtures only; the RevenueCat SDK is not in the app yet (open question 5) |
| 6 | Daily reconciliation | done (migration, Edge Function `billing-daily`, fakes for OpenAI's usage API and Langfuse, 22 unit tests, 40 checks in `npm run test:reconciliation`, decision 33). Fixtures only: no Admin key and no Langfuse project were used (open question 7) |
| 7 | Owner statistics | done (migration with seven SQL functions and a revenue view, `npm run stats`, 37 checks in `npm run test:stats`, decision 34). `npm run seed:stats-demo` fills the local database with a simulated month to look at |
| 8 | Refund protection (Apple CONSUMPTION_REQUEST) | done as far as it can be without Apple (migration, Edge Function `apple-notifications`, own signature and certificate-chain check, 17 unit tests, 39 checks in `npm run test:apple`, decision 35). The answer is prepared and stored; sending is off by default and was never exercised against Apple |
| 9 | Cost anomaly alerts and forecast | done (migration, a third step in `billing-daily`, 19 unit tests, 20 checks in `npm run test:alerts`, decision 36). Shown at the end of `npm run stats` |
| 10 | Cost vs quality of reasoning effort | done as a small report: [effort-report.md](effort-report.md) (`scripts/eval-effort.mjs`, eight scripted check-ins with known right answers, live). Low effort passed the same 51 of 51 rule checks and cost 29 % less on that call. Nothing was switched: the sample is small (see open question 4) |

## Decisions taken alone (all reversible)

Product and architecture decisions are recorded in [decisions.md](decisions.md) (23 onwards). This list is the smaller, practical ones.

1. **Git identity.** This Windows account had no git name or email, so commits would have failed. I set a repo-local identity (not global) equal to the author of the existing commits on `main`. Undo: `git config --local --unset user.name` and `user.email`.
2. **`supabase/config.toml`: `enable_anonymous_sign_ins = true`.** The local stack had it off, but the app and every existing test sign in anonymously (the remote project has it on). It only affects the local stack, unless someone runs `supabase config push`.
3. **Deno for unit tests** comes from the official `deno` npm package as a dev dependency (`npm run test:unit`), because Deno isn't installed on this machine. Tests run with `--no-lock`, so no `deno.lock` appears in the repo.
4. **Docker Desktop** wasn't running; I started it. A container from another project (`knowledge-center-dev-docling-serve-1`) is running on this machine; I left it alone.
5. **A fake OpenAI for tests** (`scripts/mock-openai.mjs`, `OPENAI_BASE_URL`). End-to-end tests of the money layer call the real Edge Functions, but the functions talk to a local fake that answers with fixed token counts. So the tests are free and repeatable, and the $3 went to measurements instead. The fake is only reachable when the functions are started with `npm run functions:mock`.
6. **Output caps lowered after measuring.** First guess: 3,000–12,000 tokens. After the live replay: about 4× the largest measured output per task (1,500–9,000). Table in `supabase/functions/_shared/llm/limits.ts`.
7. **Voice input in the replay** uses two recordings made with the Windows text-to-speech voice (not in the repo). Real recordings would be longer; at $0.0045 a minute it doesn't change the picture.
8. **Exchange rate and commission in the cost report**: ECB reference rate of 2026-12-11 (1 EUR = 1.0820 USD); 15 % store commission as the brief says (the standard rate is 30 %, shown as a side note). The three usage profiles are my estimate; they are a table at the top of `scripts/cost-model.mjs`.
9. **Budget numbers** (rows in `billing_plans` / `billing_settings`, one SQL update to change): free €1.00 a month (cheaper model from 50 %), subscriber €3.00 (cheaper model from 80 %), paused at 200 %, burst limit 30 requests a minute, €25 a day for all users together. Derived in cost-report.md, section 4.
10. **The cheaper model is gpt-5.4-mini** (`LLM_ECONOMY_MODEL`). There is no gpt-5.5-mini. I measured it with one live replay ($0.06): every feature works, cost is 11 % of gpt-5.5.
11. **Everyone is on the free plan until item 5** connects subscriptions. That includes the demo persona: an interviewer who loads Jonas gets about 7 check-ins at full quality, then the cheaper model.
12. **The old counter table** was renamed from `ai_usage` to `ai_daily_calls` (the cost log took the name) and is no longer written. Its data is kept.
13. **A bug the concurrency test found and I fixed:** the burst counter reset itself when two requests of one user arrived in the "wrong" order. Mentioned because it shows the tests earn their keep.

14. **Test fakes are started together** with `npm run mocks` (OpenAI and RevenueCat; it replaces `npm run mock:openai`).
15. **RevenueCat webhook security:** the function accepts the Authorization header value from RevenueCat's dashboard (`REVENUECAT_WEBHOOK_AUTH`) and, if set, also checks RevenueCat's signature (`REVENUECAT_WEBHOOK_SECRET`). With neither set it refuses everything. No real secret exists yet; `.env.mock` holds test values only.
16. **Sandbox purchases don't count** as subscriptions unless `REVENUECAT_ALLOW_SANDBOX=true`. For TestFlight testing set it on a test project, not in production.
17. **A refund ends access at once.** RevenueCat's documentation doesn't say what happens to the expiry date after a refund, so the database checks `refunded_at` itself instead of relying on the date.
18. **Any entitlement counts as "subscriber"** unless `REVENUECAT_ENTITLEMENT_ID` names one. There is one paid plan today; a second tier would need a mapping from entitlement to plan (the `entitlements.plan` column is there for it).
19. **The daily job has its own secret** (`BILLING_JOB_SECRET`) and no user login, like the webhook. It is not scheduled anywhere: scheduling is one `pg_cron` line on the real project, which I did not touch.
20. **Reconciliation tolerances** (200 tokens or 1 %; one cent or 2 % for cost; 1 % for request counts) are constants at the top of `_shared/billing/reconcile.ts`. They are a first guess; a week of real data will show whether they are too tight.
21. **Tracing runs in the tests now.** `.env.mock` sets Langfuse keys that point at a local fake, so the reconciliation can be tested; as a side effect every test request also sends its trace there (and nowhere else).
22. **The daily job also retries open RevenueCat events** (failed or unfinished for more than 10 minutes, at most 20 attempts), because RevenueCat itself gives up after about 80 minutes.
23. **Simulated demo data for the statistics** (`npm run seed:stats-demo`): 150 users in the cost report's three profiles, written through the real recording function. It is in the local database now, marked with request ids starting `sim-`, and the report prints a note when it includes such rows. It is an illustration, not a measurement.
24. **Revenue in the statistics is an estimate** from RevenueCat's events: price × (1 − tax − commission), with the percentages RevenueCat sends. Fine for margins, not for accounting.
25. **How a refund request is answered** (my proposal, one function): not delivered or never used → refund in full; used a little → prorated; used half a month's AI budget or more → decline. Only for users who consented.
26. **Test certificates in the repo** (`scripts/fixtures/apple/`): a throwaway chain generated with openssl so the tests can sign notifications. The two `.key` files there are test keys that protect nothing; the README in that folder says so. The repo's `.gitignore` excludes `*.key` and `*.pem`, so I added an exception for that one folder; without it the Apple tests fail on a fresh clone (I caught this in the final check and verified with a fresh clone).
27. **Apple's root is configured, not built in:** `APPLE_ROOT_CA_SHA256` must be set to the fingerprint of "Apple Root CA - G3" (download from apple.com/certificateauthority and run `openssl x509 -inform der -in AppleRootCA-G3.cer -noout -fingerprint -sha256`). I did not download it and did not want a fingerprint from memory in the code.
28. **Alert thresholds** are textbook defaults (robust z-score 3.5, at least $1 above usual, seven days of history), not tuned on real data. Alerts go to the function log and the `cost_alerts` table; set `COST_ALERT_WEBHOOK_URL` (for example a Slack incoming webhook) to be told.
29. **`npm run job:daily`** runs the daily job on the local stack (also for a range of days, or single steps), since nothing schedules it locally.
30. **The local stack now requires explicit grants** (`auto_expose_new_tables = false` in `supabase/config.toml`), like the hosted project does according to the first migration. Before, the local stack gave every new table and function to all API roles, which would have hidden a missing GRANT that only fails in production. All money-layer suites pass under it, and `test:rls` now passes locally (it failed 3 of 14 before the change).
31. **Suite runners:** `npm run test:money` runs the seven money-layer suites in a row (free, on the fakes); `npm run test:app:local` runs the app's six original suites against the local stack instead of the hosted project (live AI calls, about $0.50).
32. **The reasoning-effort eval is new, small and mine** (`scripts/eval-effort.mjs`): the repo had no evals to reuse (the README lists them under "What's next"), so I wrote eight cases with rule checks for the one call where the setting matters most. It measures facts (numbers, risk level, language, topics), not tone.
33. **`npm run lint` was never set up on `main`.** On its first run `expo lint` installs ESLint and writes a config file by itself. I ran it once during the final checks, saw that, and reverted it (no ESLint in `package.json`, no `eslint.config.js`). So the branch was checked with `npx tsc --noEmit` (clean) and `npm run check:functions` (clean), not with a linter.
34. **Temporary copies of the functions' settings.** For the low-effort and cheaper-model measurements I had made two git-ignored copies of `supabase/functions/.env.local` with one or three extra lines (`.env.low.local`, `.env.economy.local`). They contained your OpenAI key, so I deleted them at the end; `.env.local` itself is untouched. To repeat a measurement, copy `.env.local`, add `LLM_REASONING_EFFORT=low` (or the three `LLM_*_MODEL` lines), and start the functions with `--env-file` pointing at the copy.
35. **Review fixes change three behaviours** (decisions 38, 39): a prompt larger than its feature's allowance is refused with HTTP 413 instead of sent; estimates are 2–3 times larger than before; `apple-notifications` refuses everything unless `APPLE_BUNDLE_ID` is set and answers only `{ ok: true }`.
36. **The test certificates were regenerated** with Apple's purpose markers, plus negative examples (a certificate of the same root for another purpose, an intermediate that is not a CA). `scripts/fixtures/apple/make.sh` reproduces them; the CA keys are thrown away by the script.
37. **`billing-daily`, step `revenuecat`, now also re-reads lapsed subscriptions** (up to 200 per run, each once per lapse). One RevenueCat API call per user whose subscription ended.
38. **Test helpers retry a dropped connection once** (not for Edge Function calls, where a retry could count twice), and the budget suite's dates moved to the years 3000–7999 after two runs picked the same month by chance.

## Open questions for the owner

1. **Prompt caching.** Half of the AI cost is input tokens, and only Calm Now gets the cached price. Reordering the prompts so the fixed part comes first could cut the text cost by roughly 30 % (assumed). I did not do it: it changes prompts, and the evals would have to be re-run with live calls. Worth doing next?
2. **The usage profiles** in the cost report are guesses. Do light / typical / heavy match what you expect?
3. **Is the free budget right?** €1.00 a month means a free user gets full quality for about a week of daily check-ins and the cheaper model afterwards, and is never blocked in normal use. If free users should hit a wall (to make subscribing attractive), lower `pause_at_pct` for the free plan. That is a product decision I did not want to make for you.
4. **Quality of the cheaper model, and of low reasoning effort.** The cheaper model works and is cheap, but I did not evaluate its answers. Low effort passed my eight extraction cases (effort-report.md) and would save about 29 % on that call, 18 % overall; eight cases can show a collapse, not a nuance, and chat tone and Weekly Insights were not judged. Before switching either on for real users, grow the eval (`scripts/eval-effort.mjs` is a start) and add a judge for tone.

5. **RevenueCat in the app.** The server side is done and tested with fixtures. Still needed, and not something I could do tonight: a RevenueCat project, store products, the `react-native-purchases` SDK (a native build, so no Expo Go) configured with the Supabase user id as app user id, a paywall screen, and three secrets on the Edge Functions (`REVENUECAT_WEBHOOK_AUTH`, `REVENUECAT_API_KEY`, optionally `REVENUECAT_WEBHOOK_SECRET`). In RevenueCat's dashboard the webhook URL is `https://<project>.supabase.co/functions/v1/revenuecat-webhook`.
6. **Anonymous accounts and paid subscriptions.** After a reinstall the user has a new, empty account; "Restore purchases" moves the subscription to it, but not the data (decision 32). Linking an email before selling subscriptions would close that. Is that the plan?
7. **Reconciliation against the real services.** It needs an OpenAI Admin key (`OPENAI_ADMIN_KEY`, created in the OpenAI dashboard; the normal API key can't read usage) and the Langfuse keys the functions already use. The first real run should be watched: two details of Langfuse's API are documented inconsistently (decision 33), and the job is written to cope with both, but that is untested against the live service.
8. **Consent for refund data.** Apple only allows an answer to a refund request if the user agreed to share usage data. The table and the rule exist; the app has no screen for it, so nobody has agreed and nothing would ever be sent. Add a switch (for example on the paywall or in settings)? And are the thresholds in decision 35 what you want?
9. **Apple notifications in production.** An app has one notification URL, and RevenueCat wants it. Check in RevenueCat's dashboard whether it forwards Apple's notifications unchanged to a second URL (then point that at `apple-notifications`), or use RevenueCat's own "Refund Control" instead, which answers without usage data.
10. **Four of the app's six original test suites were already out of date on `main`** (the README says they were "not re-run after the latest changes"). Run against the local stack with live calls tonight: `test:rls` 14/14 and `test:checkin` 15/15 pass. The others fail on checks that describe an older app, not on anything the money layer touches: `test:rag` and `test:deep-dives` expect the old 17-entry student persona, but `seed-demo` has loaded Jonas (22 entries, with a ready-made analysis) since before this branch; `test:untangle` expects 1–3 plan steps while the prompt asks for 2–4; `test:community` expects the old review fields (`situation`, `solution`, `comment`) while the function returns `title` and `body`. I left them as they are: what the right expectations are now is your call. The functions themselves answered correctly in every one of these runs.

## Spending log (OpenAI, cap $3.00, stop at about $2.50)

Read from the cost log (`ai_usage`), not estimated.

| When | What | Cost |
|---|---|---:|
| item 3 | Trial: one short check-in, live | $0.07 |
| item 3 | Replay of ten sessions, current settings | $0.58 |
| item 3 | Replay of ten sessions, low reasoning effort | $0.47 |
| item 4 | Replay of ten sessions on the cheaper model (gpt-5.4-mini) | $0.06 |
| end | The app's original suites against the local stack, live (`test:rag` twice, `test:deep-dives`, `test:untangle`, `test:checkin`, `test:community`, one probe) | $0.51 |
| item 10 | Effort eval: eight check-ins at default effort | $0.20 |
| item 10 | Effort eval: eight check-ins at low effort | $0.14 |
| | **Total for the night** | **$2.02** |

No live call was made after that. The rest of the work ran on the local fakes.
