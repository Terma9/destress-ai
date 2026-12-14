# The money layer

Destress AI pays OpenAI for every AI call and (soon) earns money from subscriptions. The money layer is the part of the backend that knows both sides: what each call costs, how much a user may use, who has paid, and whether the numbers are right.

It was built on the branch `money-layer` on 2026-12-14. Everything here runs on the local Supabase stack; nothing was deployed, and no real payment service was called. What that means for going live is in [section 9](#9-going-live).

Related documents: [cost-report.md](cost-report.md) (what a user costs, measured), [effort-report.md](effort-report.md) (reasoning effort: cost vs quality), [decisions.md](decisions.md) records 23–37 (why it is built this way), [money-layer-interview-notes.md](money-layer-interview-notes.md), [money-layer-progress.md](money-layer-progress.md) (the night's log and the open questions).

## 1. What was built

| # | What | In one sentence | Where |
|---|---|---|---|
| 1 | A cap on every AI call | Every call sends `max_output_tokens`, so the most it can cost is known before it starts | `_shared/llm/limits.ts` |
| 2 | A cost log | Every AI call becomes one row with its tokens and its real cost, calculated from dated prices | migration `…010000_ai_cost_log`, `_shared/billing/usage.ts`, `meter.ts` |
| 3 | A cost report | Ten demo sessions replayed with live calls: what a session, a user and a month cost | `scripts/replay-sessions.mjs`, `scripts/cost-model.mjs`, [cost-report.md](cost-report.md) |
| 4 | A budget in money | Each user has an AI budget per month, all users together one per day; near the budget a cheaper model, far above it a pause | migration `…020000_ai_budget`, `_shared/billing/budget.ts`, `estimate.ts` |
| 5 | Subscriptions | RevenueCat's webhook tells us something changed; we then read the user's state from RevenueCat and store it | migration `…030000_entitlements`, function `revenuecat-webhook` |
| 6 | Daily reconciliation | Once a day our cost log is compared with OpenAI's usage and cost numbers and with Langfuse; differences are stored | migration `…040000_reconciliation`, function `billing-daily` |
| 7 | Owner statistics | Cost per user and feature, how unevenly users cost, revenue and margin | migration `…050000_owner_stats`, `npm run stats` |
| 8 | Refund requests | When Apple asks about a refund, the answer is prepared from the user's real usage, only if the user consented | migration `…060000_apple_consumption`, function `apple-notifications` |
| 9 | Alerts and forecast | The daily job reports a day, feature or user that cost far more than usual, and forecasts the month | migration `…070000_cost_alerts`, `_shared/billing/anomaly.ts` |
| 10 | Effort eval | A small test: does low reasoning effort make the check-in extraction worse? | `scripts/eval-effort.mjs`, [effort-report.md](effort-report.md) |

The key numbers from the cost report (measured with live calls unless marked):

- A short check-in costs **$0.077**, a long one $0.139, Weekly Insights $0.085 per run.
- A typical user costs about **$2.23 (€2.06) a month**, a heavy user $5.37 (assumed usage × measured session costs).
- Of a €4.99 subscription about €3.56 arrive (assumed: 19 % VAT, 15 % commission). A typical user leaves about €1.50; a heavy user costs more than they pay.
- 49 % of the cost is input tokens. Low reasoning effort saves 18 % overall.
- The old limit of 80 calls a day allowed $24 a month of ordinary chatting, and far more with large messages. That is why the limit is now in money.

## 2. Architecture

No new service. The money layer is tables and functions in the same Postgres database, plus code in the same Edge Functions ([decision 37](decisions.md) says why).

```mermaid
flowchart TB
  app["App (Expo)"]

  subgraph edge["Supabase Edge Functions"]
    feat["AI functions<br/>checkin-chat, checkin-complete, untangle-*, …<br/>each wrapped in metered()"]
    rcw["revenuecat-webhook"]
    apl["apple-notifications"]
    daily["billing-daily<br/>(once a day)"]
  end

  subgraph db["Postgres (server-only tables, micro-USD)"]
    budget["Budget<br/>billing_plans, ai_budget_periods, ai_budget_days"]
    log["Cost log (append-only)<br/>ai_usage + model_prices"]
    ent["entitlements"]
    inbox["Inboxes<br/>revenuecat_events, apple_notifications"]
    recon["reconciliation_runs / _differences"]
    alerts["cost_alerts, cost_forecasts"]
    refund["apple_consumption_requests<br/>refund_data_consents"]
    stats["stats_*() functions"]
  end

  openai["OpenAI API"]
  rc["RevenueCat"]
  apple["Apple App Store"]
  admin["OpenAI usage and costs API<br/>Langfuse metrics API"]
  owner["Owner: npm run stats"]

  app -->|"1 request"| feat
  feat -->|"2 admit: may it run, which model?"| budget
  feat -->|"3 AI call with output cap"| openai
  feat -->|"4 record: tokens and real cost"| log
  log -->|"adds to spent"| budget
  feat -->|"5 release the estimate"| budget
  ent -->|"plan: free or subscriber"| budget

  rc -->|"webhook: something changed"| rcw
  rcw -->|"store once"| inbox
  rcw -->|"read the state fresh"| rc
  rcw --> ent

  apple -->|"signed notification"| apl
  apl -->|"store once"| inbox
  apl -->|"usage since purchase"| log
  apl --> refund

  daily -->|"compare"| admin
  daily --> recon
  daily --> alerts
  daily -->|"retry open events"| inbox
  log --> stats
  stats --> owner
```

Three rules hold everywhere:

1. **Money is whole micro-USD** (1 USD = 1,000,000). No decimals, so no rounding surprises when thousands of small costs are added. Euro appears only in reports, with the exchange rate written next to it.
2. **Clients can't touch money data.** Every money table has row-level security with no policy for users and no grant to them; only the Edge Functions (service role) read and write. The one exception: a user may read their own `entitlements` row and manage their own refund-data consent.
3. **The cost log is append-only.** Triggers refuse updates, deletes and TRUNCATE, also for the database owner. A correction is a new row or a new price row, never a changed one.

## 3. One request, step by step

Example: a user sends a message in the check-in chat.

1. **Admit.** `metered('checkin-chat', …)` asks the database once: `ai_budget_admit()`. It calculates nothing itself; it passes the request's worst-case cost (request size + the server's context allowance + the output cap, at list prices, here about 21 cents). The database locks the user's counter row and the day's global row, and admits the request only if *spent + pending + this estimate* still fits. The estimate is added to `pending`. The answer says: allowed, and on which level.
   - **normal**: the configured model (gpt-5.5).
   - **economy** (free plan from 50 % of the budget, subscribers from 80 %): the cheaper model (gpt-5.4-mini, about 11 % of the cost). The user notices nothing else.
   - **paused** (200 % of the budget, more than 30 requests in a minute, or the global daily budget used up): HTTP 429 with a sentence the app shows as it is, for example "You've used up this month's AI allowance. It starts again on the 1st of next month." The handler never runs.
2. **Call.** The handler calls OpenAI with `max_output_tokens` for its task (section 4). Just before the prompt is sent, its size in bytes is compared with the input the request was admitted for (a token is at least one byte). A prompt that doesn't fit is not sent; the app gets HTTP 413 "That is too much text for the AI to read at once." This matters because part of every prompt is stored text the user can write themselves (memory, titles, summaries): without the check a user could store a megabyte there and have each request cost far more than was reserved for it.
3. **Record.** When the call has finished (for a streamed answer: after the last chunk), one row goes to `ai_usage`: tokens, audio milliseconds, duration, status, the trace id, and the cost. The database calculates the cost from the price row that was valid at that moment and adds it to the user's `spent` in the same transaction. This happens in the background; the user's answer doesn't wait for it.
4. **Release.** The estimate is taken out of `pending`. What stays is the real cost, here about 0.7 cents.

Why estimate first: between "may I?" and "what did it cost?" several seconds pass, and other requests of the same user arrive in between. Without the estimate, twenty parallel requests would all see the same free budget and all run.

## 4. Caps per task

`max_output_tokens` counts reasoning tokens and the visible answer together. A reasoning model can spend the whole cap on thinking and return nothing; so a cap needs room for both. The caps are about 4× the largest output measured for each task in the live replay, never below 1,500.

| Task | Used by | Largest measured output (of it reasoning) | Cap |
|---|---|---:|---:|
| `chat:checkin` | check-in chat reply | 224 (169) | 1,500 |
| `chat:calm` | Calm Now reply | 224 (169) | 1,500 |
| `chat:solve` | Stress Solving reply | 224 (169) | 1,500 |
| `json:checkin` | the record after a check-in | 1,169 (516) | 5,000 |
| `json:deep_dives` | Weekly Insights | 2,125 (1,552) | 9,000 |
| `json:untangle_plan` | a Stress Solving plan | 761 (443) | 3,500 |
| `json:story_review` | community story check | 389 (194) | 2,000 |
| `json:comment_review` | community comment check | 69 (28) | 1,500 |
| anything not in the table | | | 8,000 |

(The three chat tasks were measured together: 28 calls.) The sample is small: 37 calls in total. A cap that turns out too tight shows as status `incomplete` in `ai_usage`, and is raised without a deploy by setting a secret, for example `LLM_MAX_OUTPUT_TOKENS_JSON_CHECKIN=6000`. Reasoning effort is not sent by default (gpt-5.5 then uses medium); it can be set for all tasks (`LLM_REASONING_EFFORT=low`) or for one (`LLM_REASONING_EFFORT_JSON_CHECKIN=low`).

What a cut-off call does: a chat reply delivers the text so far; a structured answer that is cut off is an error for the app ("try again") and nothing half-finished is saved. Both are billed and logged as `incomplete`.

## 5. Subscriptions, reconciliation, statistics, refunds, alerts

**Subscriptions (item 5).** RevenueCat sends a webhook for every change. The function checks the shared secret (and RevenueCat's signature, if configured), stores the event under its id, and then asks RevenueCat's API for the user's current state. Only that answer is stored in `entitlements`. So an event arriving twice, late or out of order does no harm: the second copy is recognised by its id, and a late one triggers a fresh read that returns today's truth. A stored state is replaced only by a newer one. Once a day the job also re-reads every user whose subscription ran out without RevenueCat having been asked since: if the event of a renewal was lost, this finds the new period. The budget reads the plan from there: an active entitlement means plan `subscriber` (€3.00 budget instead of €1.00). A refund ends access at once.

**Reconciliation (item 6).** Once a day `billing-daily` compares yesterday's cost log, per model, with three outside numbers: OpenAI's usage API (requests and tokens), OpenAI's costs API (dollars) and Langfuse (total tokens). Small differences are tolerated (for example 200 tokens or 1 %). Everything else is stored with the day, the model, our number and theirs. The job never corrects anything; it reports.

**Statistics (item 7).** SQL functions over the cost log and the RevenueCat events: usage and cost per feature and per user, the distribution (median, p90, p99, the share of the top 10 % of users), revenue and margin per user. `npm run stats` prints them. They use numbers only, never conversation content.

**Refund requests (item 8).** Apple may ask for "consumption information" when a customer requests a refund, and wants the answer within 12 hours. `apple-notifications` verifies Apple's signature and certificate chain (exactly three certificates up to the pinned root, with Apple's markers for "App Store signing" on the first two, as Apple's own library checks), accepts only notifications for our bundle id, stores the notification once, and prepares the answer from what the database knows: did the user consent, was the subscription granted, how much AI did they use since the purchase. Not delivered or never used → refund in full; used a little → refund the unused part; used half a month's AI budget or more → decline. Without consent nothing is prepared for sending, as Apple requires. Sending is switched off by default.

**Alerts and forecast (item 9).** The daily job also asks: was yesterday unusual? It compares the day's total cost and each feature's cost with the 28 days before, and each user with the other users of that day, using the robust z-score (distance from the median, counted in median distances; threshold 3.5). An alert also needs a minimum amount ($1), so small numbers stay quiet. The month's forecast adds the days so far and draws the remaining days at random from them, 2,000 times; it reports the middle and an 80 % range.

## 6. Decisions and trade-offs

The full records are in [decisions.md](decisions.md), 23–37. The ones that shape the design:

| Decision | What was given up |
|---|---|
| No separate billing service: Postgres + Edge Functions | A service could scale on its own and be reused by other products. Not needed at this size; one more thing to run and to keep consistent with the database |
| Estimate first, correct after (two numbers per counter row) instead of a hold per request | No record of single reservations. A crashed request leaves its estimate behind until it is cleared after 15 minutes |
| Fail closed on the budget, fail open on tracing | If the budget can't be checked, users get an error although OpenAI is fine. The other way round a database problem would mean unlimited spending |
| Cost recording in the background | A crash between the AI call and the write loses that row (see failure modes). Waiting for the write would make every answer slower |
| A cheaper model before a pause | Quality drops silently near the budget, and the cheaper model's quality was not evaluated |
| The webhook is only a signal | One extra API call to RevenueCat per event, and a dependency on RevenueCat's API being up (events are retried) |
| Reconciliation reports, never corrects | A person has to look at a difference. An automatic correction would hide the bug that caused it |
| Our own signature check for Apple instead of Apple's library | The same checks as the library except one: no revocation check (OCSP). About 200 lines of our own to keep correct |
| The estimate's input size is enforced, not assumed | Estimates are 2–3 times larger than a measured-average bound would be, and a request with an unusually long prompt is refused (413) rather than run |
| Robust z-score instead of a fixed threshold or a forecasting library | It needs a week of history, and it knows nothing about weekly rhythm or growth |
| No double-entry ledger | Fine while we only spend against a budget. Selling prepaid credits would need one |

## 7. Failure modes

| What fails | What happens | How it is noticed or repaired |
|---|---|---|
| The budget check (database unreachable, timeout) | The request is refused with 503 before any AI call. No money is spent | Function log: `Budget check failed` |
| Twenty requests of one user at the same moment | They are checked one after the other on the locked counter row; the ones that no longer fit are refused | Tested: `npm run test:budget`, concurrency section |
| An AI call fails | It is logged with status `error` and cost 0; after the release it has used no budget | Cost log |
| An AI call is cut off by its cap | Billed and logged as `incomplete`; chat shows the text so far, structured answers return an error | `select task, count(*) from ai_usage where status = 'incomplete' group by 1` |
| Writing the cost row fails | One retry with the same request id (the id is unique, so a retry can't double-count). Then a log line `ai_usage_not_recorded` with all the numbers. The user's answer is not affected; this cost is missing from the budget | The next day's reconciliation shows our numbers below OpenAI's |
| The function crashes after the AI call, before the write | The row is lost; the estimate stays in `pending` and is cleared 15 minutes after the user's last admission | Reconciliation, as above |
| Releasing the estimate fails | Retried once if the database answered with an error. After a timeout it is not sent again (nobody knows whether it arrived, and releasing twice would take away another request's reservation). Log line `ai_budget_not_released`; cleared after 15 minutes like above. Until then the user has a little less budget | Function log |
| A prompt is larger than what was reserved (for example a huge stored memory) | The call is not sent. Logged as an `error` call with cost 0; the app gets 413 with a message | Function log: `ai_input_too_large` with feature and sizes |
| A model without a price row | The log row has cost `null` and counts as "unpriced". The budget is still charged, at the highest current price of any model, so a forgotten price row can't switch the limits off | `ai_usage_daily(day)` returns `unpriced_calls`; the reconciliation against OpenAI's costs shows the gap. Fix: add the price row |
| OpenAI changes a price | Add a price row with its start date (`set_model_price`). Old rows keep their old cost | Reconciliation against the costs API shows a difference until then |
| The counters drift from the log | `ai_budget_resync(month)` rebuilds `spent` from the cost log (it locks the counters for the milliseconds it takes) | Compare the two sums |
| A renewal's webhook never arrives | Our row says the subscription ran out. The daily job re-reads such users from RevenueCat once and finds the new period | `billing-daily` answer: `revenuecat.lapsed` |
| A webhook arrives twice | The second copy finds its event id already stored and is answered 200 without doing anything | Tested: `npm run test:entitlements` |
| Webhooks arrive out of order | Each one triggers a fresh read from RevenueCat, and a stored state is only replaced by a newer one | Tested |
| RevenueCat's API is down when a webhook arrives | The event is stored, marked failed and answered 500, so RevenueCat retries (five times in about 80 minutes). After that the daily job retries open events, up to 20 times | `revenuecat_events` with status `failed` |
| A forged webhook or notification | RevenueCat: wrong secret or signature → 401. Apple: the signature or the chain doesn't lead to the pinned root, or the certificates are not the ones for App Store signing → 401. A genuine notification for another app is stored and ignored | Tested |
| The daily job doesn't run | Nothing breaks. Reconciliation, alerts and forecast are missing for that day; `npm run stats` says "not run for any day" | Run it by hand for the day: `{ "day": "YYYY-MM-DD" }` |
| One source of the reconciliation fails | Stored as `failed` for that source; the other sources and the other steps still run | `reconciliation_runs` |
| Deploying migrations and functions not together | For the minutes in between, AI requests are refused (old functions miss the old counter, or new functions miss the budget). Fails closed, not open | Deploy both in one go, at a quiet hour |

## 8. How to run tests and reports

Everything runs against the local stack. Docker must be running.

```bash
npx supabase start            # the local stack
npm run stack:env             # writes .env.stack.local (local keys only)
npm run mocks                 # terminal 1: fake OpenAI, RevenueCat, usage APIs
npm run functions:mock        # terminal 2: the Edge Functions, talking to the fakes
```

| Command | What it checks | Checks |
|---|---|---:|
| `npm run test:unit` | Deno unit tests of caps, metering, RevenueCat, reconciliation, Apple, alerts | 142 |
| `npm run check:functions` | Type check of all Edge Functions | |
| `npm run test:money` | The seven suites below, one after the other | 347 |
| `npm run test:cost-log` | Every call is logged once with the right cost; the log can't be changed; clients see nothing | 63 |
| `npm run test:budget` | Admit, levels, pause messages, burst, global budget, 20 parallel requests, prompt size | 80 |
| `npm run test:entitlements` | Webhook security, duplicates, order, refunds, transfers, retries | 61 |
| `npm run test:reconciliation` | Matching numbers, each kind of difference, a failing source | 40 |
| `npm run test:stats` | The statistics functions against hand-calculated values | 37 |
| `npm run test:apple` | Signature and chain, consent, each answer, duplicates | 39 |
| `npm run test:alerts` | A spike, the day after, an empty day, the forecast | 20 |

These are free: the functions talk to local fakes that answer with fixed token counts.

Reports:

```bash
npm run stats                              # this month so far
npm run stats -- --month 2026-12           # a month; also --from / --to, --rate, --top
npm run seed:stats-demo                    # a simulated month to look at (marked as simulated)
npm run job:daily -- --from 2026-12-01 --to 2026-12-13 --steps costs   # alerts and forecasts for those days
npm run report:cost                        # rebuilds docs/cost-report.md from the stored replays
node scripts/eval-effort.mjs --report      # rebuilds docs/effort-report.md
```

Live calls (cost money, need `npm run functions:live` with an OpenAI key in `supabase/functions/.env.local`): `npm run replay` (about $0.60 for ten sessions), `scripts/eval-effort.mjs --label=…` (about $0.20), `npm run test:app:local` (the app's original suites, about $0.50). The app's original `npm run test:checkin` and friends still point at the hosted project through `.env`, as before.

## 9. Going live

Nothing of this was deployed. In order:

1. **Migrations and functions together.** `supabase db push`, then `supabase functions deploy` right after. In between, AI requests are refused (see failure modes).
2. **Secrets** on the Edge Functions:

   | Secret | For | Needed |
   |---|---|---|
   | `LLM_ECONOMY_MODEL` | the cheaper model near the budget (default gpt-5.4-mini) | optional |
   | `REVENUECAT_WEBHOOK_AUTH` | the Authorization value set in RevenueCat's dashboard | for subscriptions |
   | `REVENUECAT_API_KEY` | RevenueCat secret key (`sk_…`), to read a subscriber | for subscriptions |
   | `REVENUECAT_WEBHOOK_SECRET` | RevenueCat's signing secret | optional, stronger |
   | `REVENUECAT_ENTITLEMENT_ID`, `REVENUECAT_ALLOW_SANDBOX` | which entitlement counts; sandbox purchases on a test project | optional |
   | `BILLING_JOB_SECRET` | a long random value; the daily job accepts only this | for the daily job |
   | `OPENAI_ADMIN_KEY`, `OPENAI_PROJECT_ID` | an Admin key (the normal key can't read usage) | for reconciliation |
   | `LANGFUSE_PROJECT_ID` | next to the Langfuse keys already set | for reconciliation |
   | `COST_ALERT_WEBHOOK_URL` | where alerts are posted, e.g. a Slack incoming webhook | optional |
   | `APPLE_ROOT_CA_SHA256`, `APPLE_BUNDLE_ID` | fingerprint of "Apple Root CA - G3"; the app's bundle id. Both are required: without either, every notification is refused | for refund requests |
   | `APPLE_SEND_CONSUMPTION`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | only to actually send answers to Apple | later |

3. **Schedule the daily job.** Supabase's documented way is `pg_cron` + `pg_net`, with the address and the secret kept in Vault. Run once in the SQL editor of the real project:

   ```sql
   -- needs the extensions pg_cron and pg_net
   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
   select vault.create_secret('<the value of BILLING_JOB_SECRET>', 'billing_job_secret');

   select cron.schedule(
     'billing-daily',
     '15 3 * * *',          -- every day at 03:15
     $$
     select net.http_post(
       url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/billing-daily',
       headers := jsonb_build_object(
         'Content-Type', 'application/json',
         'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'billing_job_secret')
       ),
       body := '{}'::jsonb
     ) as request_id;
     $$
   );
   ```

   The job checks "yesterday" in UTC, so it should run a few hours after midnight UTC; the pattern is from Supabase's guide, adapted to this function's own secret. Two things the guide doesn't state and that I did not verify: the time zone `pg_cron` uses on the project (assumed UTC) and `pg_net`'s request timeout (if the job's result is cut off, that only affects the stored HTTP response, not the job). The guide warns that a role that can log in to the database can read the header from `net.http_request_queue` while the request waits; that is why the job has its own secret and not the service key.

4. **What was only tested with fixtures** and needs a watched first run: RevenueCat (no project exists yet, and the app has no SDK and no paywall), the reconciliation against OpenAI's and Langfuse's real APIs, and everything Apple. Details are in the open questions of the [progress log](money-layer-progress.md).

## 10. Limits

- The usage profiles in the cost report (light, typical, heavy) are assumptions. The session costs under them are measured.
- The budget numbers (€1.00 free, €3.00 subscriber, pause at 200 %) are a first proposal derived from that report.
- The cheaper model was measured for cost and checked for "every feature works", not for quality.
- The caps come from 37 live calls.
- The input allowances per feature (32,000 bytes for a chat prompt, 120,000 for Weekly Insights) are about four times what the demo account needs. They were checked on the fakes only; a real user with very long entries could meet the 413. Raise `context` in `_shared/billing/estimate.ts` if that happens (the estimate rises with it).
- A reservation that is never released (a crashed function, a release that timed out) is dropped 15 minutes after the *last* admission on that counter. For one user that is soon. On the global day counter, which sees an admission every few seconds once there is traffic, it stays until midnight UTC. It errs on the safe side (a little less room), and each one is at most one request's estimate; many crashes on one day would add up. A reservation table with its own expiry would fix it; that was decided against for now (decision 28).
- Audio is estimated at 2 ms per byte (4 kbit/s or more). A recording at a lower bitrate would be under-estimated; the real cost is still recorded.
- Alert and reconciliation thresholds are defaults, not tuned on real data.
- Revenue in the statistics is an estimate from RevenueCat's events (price minus the tax and commission percentages RevenueCat sends). Good for margins, not for bookkeeping.
- Four of the app's six original end-to-end suites describe an older version of the app (they were already out of date on `main`); see the progress log.

## 11. Sources

All facts about outside services were read in the official documentation on 2026-12-14, not taken from memory.

**OpenAI**
- Prices (gpt-5.5 $5.00 / $0.50 cached / $30.00 per 1M tokens; gpt-5.4-mini $0.75 / $0.075 / $4.50; text-embedding-3-small $0.02; gpt-transcribe $0.0045 per minute): https://developers.openai.com/api/docs/pricing and the model pages under https://developers.openai.com/api/docs/models/
- `max_output_tokens` includes reasoning tokens; incomplete responses; reasoning effort values and gpt-5.5's default (medium): https://developers.openai.com/api/docs/guides/reasoning , https://developers.openai.com/api/reference/resources/responses/methods/create
- Usage fields (`input_tokens_details.cached_tokens`, `cache_write_tokens`, `output_tokens_details.reasoning_tokens`): the same reference; cost formula: https://developers.openai.com/api/docs/guides/prompt-caching
- Organization usage and costs API (Admin key, parameters, result fields): https://developers.openai.com/api/reference/administration/overview and the `usage` and `costs` pages below it

**RevenueCat**
- Webhook fields and event types: https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields , https://www.revenuecat.com/docs/integrations/webhooks/sample-events , https://www.revenuecat.com/docs/integrations/webhooks/event-flows
- Authorization header, signature (`X-RevenueCat-Webhook-Signature`), retries (five in about 80 minutes), duplicates, and the recommendation to call `GET /subscribers` after any webhook: https://www.revenuecat.com/docs/integrations/webhooks
- `GET /v1/subscribers/{app_user_id}`: https://www.revenuecat.com/docs/api-v1/customers , https://www.revenuecat.com/docs/api-v1/customer-info-model
- App user ids, transfers: https://www.revenuecat.com/docs/customers/user-ids , https://www.revenuecat.com/docs/projects/restore-behavior
- Refund Control: https://www.revenuecat.com/docs/customers/refund-control

**Apple**
- Notification format and `CONSUMPTION_REQUEST`: https://developer.apple.com/documentation/appstoreservernotifications/notificationtype , `…/responsebodyv2decodedpayload` , https://developer.apple.com/documentation/appstoreserverapi/jwstransactiondecodedpayload
- Which certificates count (exactly three; markers 1.2.840.113635.100.6.11.1 on the signing certificate and 1.2.840.113635.100.6.2.1 on the intermediate; bundle id and environment are compared): Apple's own library, https://github.com/apple/app-store-server-library-node/blob/main/jws_verification.ts
- Send Consumption Information (v2 endpoint, 202, the five body fields, 12 hours, consent): https://developer.apple.com/documentation/appstoreserverapi/send-consumption-information , `…/consumptionrequest`
- Commission (30 %, 15 % in the Small Business Program): https://developer.apple.com/app-store/small-business-program/

**Langfuse**
- Metrics API v2 (the v1 daily endpoint was removed from Langfuse Cloud on 2026-11-16): https://langfuse.com/docs/metrics/features/metrics-api , https://cloud.langfuse.com/generated/api/openapi.yml
- How cost is derived from usage: https://langfuse.com/docs/observability/features/token-and-cost-tracking

**Supabase**
- Scheduling an Edge Function with pg_cron, pg_net and Vault: https://supabase.com/docs/guides/functions/schedule-functions

**Other**
- Exchange rate: ECB euro reference rate of 2026-12-11, 1 EUR = 1.0820 USD.
- Robust z-score and the threshold 3.5: Iglewicz and Hoaglin, "How to Detect and Handle Outliers" (1993). This one is from the literature as I know it, not re-read tonight.

Not verified, and handled in code as "could be either": which usage shape `gpt-transcribe` returns (tokens or seconds); whether Langfuse's API takes Basic or Bearer authentication (both are documented; the job tries both); what RevenueCat does to `expires_date` after a refund (the database checks `refunded_at` itself); how fresh OpenAI's usage and cost data is.
