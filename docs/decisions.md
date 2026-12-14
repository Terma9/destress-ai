# Decisions

The important decisions behind Destress AI, each as a short record: what the situation was, what was decided, which alternatives were considered, and what follows from it. Grouped by area, roughly in the order they were made.

- **Platform:** [1 Expo](#1-expo--react-native-one-codebase) · [2 Supabase](#2-supabase-as-the-backend) · [3 AI only on the server](#3-every-ai-call-runs-on-the-server) · [4 Provider-neutral AI](#4-a-provider-neutral-ai-interface) · [5 Anonymous accounts](#5-anonymous-accounts-first)
- **Product:** [6 Conversation instead of sliders](#6-a-conversation-instead-of-sliders) · [7 AI suggests, user decides](#7-the-ai-suggests-the-user-decides) · [8 One check-in per day](#8-one-check-in-per-day-in-the-evening) · [9 Weekly Insights](#9-weekly-insights-automatic-once-a-week) · [10 Calm Now vs. Stress Solving](#10-two-ways-to-deal-with-stress) · [11 Community](#11-a-moderated-anonymous-community)
- **AI design:** [12 Structured outputs](#12-structured-outputs-for-everything-the-app-reads) · [13 Code counts, the model interprets](#13-code-counts-the-model-interprets) · [14 Citations by label](#14-citations-by-short-label-validated-in-code) · [15 RAG in Postgres](#15-rag-with-pgvector-in-the-same-database) · [16 Topic chunks, small-to-big](#16-topic-chunks-with-small-to-big-retrieval) · [17 When to make a plan](#17-the-model-decides-when-its-ready-to-make-a-plan)
- **Reliability and operations:** [18 Transactions](#18-saving-a-check-in-in-one-transaction) · [19 Quota](#19-a-daily-ai-quota-that-fails-closed) · [20 Tracing](#20-tracing-with-langfuse-without-an-sdk) · [21 Web demo](#21-a-web-demo-with-a-seeded-persona)
- **Design:** [22 Calm, not "AI-looking"](#22-a-calm-design-that-doesnt-look-like-a-typical-ai-app)
- **Money layer:** [23 Output cap](#23-an-output-cap-on-every-ai-call) · [24 Micro-USD](#24-money-as-whole-micro-usd) · [25 Cost log](#25-an-append-only-cost-log-with-dated-prices) · [26 Server-only money data](#26-money-data-is-server-only-via-the-service-role) · [27 Recording beside tracing](#27-cost-recording-beside-tracing-not-inside-it) · [28 Budget](#28-a-budget-in-money-estimate-first-correct-after) · [29 Fair-use levels](#29-fair-use-levels-a-cheaper-model-before-a-pause) · [30 Webhook as a signal](#30-a-subscription-webhook-is-a-signal-the-state-is-read-fresh) · [31 Inbox](#31-an-inbox-table-makes-each-webhook-event-count-once) · [32 Customer id](#32-the-supabase-user-id-is-the-revenuecat-customer-id) · [33 Reconciliation](#33-a-daily-reconciliation-that-reports-and-never-corrects) · [34 Owner statistics](#34-owner-statistics-as-database-functions-read-with-a-script) · [35 Refund requests](#35-apples-refund-requests-answered-from-real-usage-only-with-consent) · [36 Cost alerts and forecast](#36-cost-alerts-with-a-robust-score-and-a-forecast-with-a-range) · [37 No billing service](#37-the-money-layer-lives-in-postgres-and-the-edge-functions-not-in-a-service-of-its-own)

---

## Platform

### 1. Expo / React Native: one codebase
- **Context:** The app should be a real phone app, but also be easy to show to anyone with a link.
- **Decision:** Expo with React Native and TypeScript, expo-router for file-based navigation.
- **Alternatives:** Native Swift/Kotlin (twice the work, no web). Flutter (a weaker web build for the demo). A web-only app (not a real app, no microphone and notifications in the same way).
- **Consequences:** One codebase runs on iOS, Android and the web demo. Web has its own gotchas: no AsyncStorage during static rendering, the Vercel `node_modules` upload issue (see [lessons](lessons-learned.md)).

### 2. Supabase as the backend
- **Context:** Accounts, a database, server code for the AI, all with personal health data.
- **Decision:** Supabase in the EU: Postgres with row-level security, Auth, Edge Functions (Deno).
- **Alternatives:** Firebase (no SQL, no pgvector, rules language instead of SQL). An own backend server (more to run and secure).
- **Consequences:** Security lives in the database (RLS), so even a buggy client can't read someone else's data. Server code runs next to the data. The vector search for RAG can live in the same database (decision 15).

### 3. Every AI call runs on the server
- **Context:** The app needs OpenAI, but anything shipped in an app can be extracted.
- **Decision:** The app never calls OpenAI. Every AI feature is an Edge Function; keys are Supabase secrets.
- **Alternatives:** Calling OpenAI from the app (the key would be public within days).
- **Consequences:** Quotas, moderation and tracing can't be bypassed. One extra network hop per request.

### 4. A provider-neutral AI interface
- **Context:** The project started with an OpenAI key, but switching to Claude or another model later should be easy.
- **Decision:** Functions only talk to interfaces (`LLMProvider`, `Embedder`, `Transcriber`). OpenAI is one adapter. Models are set per task via secrets (chat, extraction, analysis, embeddings, speech-to-text).
- **Alternatives:** Using the OpenAI SDK directly in every function.
- **Consequences:** A new provider is one new adapter file. Changing a model needs no deploy. The same seam is used for tracing: the adapter reports each call, and something else decides what to do with it.

### 5. Anonymous accounts first
- **Context:** A sign-up wall before the first check-in loses people, and an interviewer shouldn't need an account.
- **Decision:** Every device gets an anonymous Supabase account on first start.
- **Alternatives:** Email sign-up from the start.
- **Consequences:** Zero friction, pseudonymous user ids everywhere. Data is tied to the device until accounts can be upgraded to email/Apple/Google (planned; Supabase keeps the same user id, so nothing is lost).

---

## Product

### 6. A conversation instead of sliders
- **Context:** Mood trackers ask you to rate yourself every day. That gets boring, and the numbers lack context.
- **Decision:** The core of the app is a short evening conversation. The AI picks up stress, sleep and mood from it.
- **Consequences:** The data has reasons attached ("you lay awake until 1"), which makes patterns explainable. Costs an AI call per message, hence the quota (decision 19).

### 7. The AI suggests, the user decides
- **Context:** Automatically extracted values can be wrong, and a health app that overrules you loses trust.
- **Decision:** After the check-in, the AI shows its suggested values with a short reason each. The user confirms or adjusts. Adjusted values are marked `manual` and always win, even if the check-in is continued later.
- **Consequences:** Users stay in control, and corrections are a quality signal (planned as a Langfuse score).

### 8. One check-in per day, in the evening
- **Context:** Several entries a day make the calendar and the statistics confusing.
- **Decision:** One entry per day. Opening the check-in again continues today's entry; it's analysed again as a whole.
- **Consequences:** A clean calendar with one value per metric and day. Requires the update-or-insert logic in `save_checkin`.

### 9. Weekly Insights, automatic once a week
- **Context:** Patterns need enough days to be real. An "analyse now" button invites over-interpretation of two entries.
- **Decision:** Generated automatically when the app opens, at least 7 days after the last one and with at least 3 new check-ins. Renamed from "Deep Dives" to make the rhythm clear.
- **Consequences:** Something to look forward to each week. The demo ships fixed insights, so they stay simple to read.

### 10. Two ways to deal with stress
- **Context:** "I'm panicking right now" and "this keeps happening every week" need very different help.
- **Decision:** Untangle has two modes. **Calm Now**: calming in the moment, small exercises and tips, no plan. **Stress Solving**: understand the stressor, make a plan from the user's own history, update it over time, mark it solved.
- **Consequences:** Each prompt can be focused. Calm Now can point to an existing plan. A solved plan feeds the community.

### 11. A moderated, anonymous community
- **Context:** Stories from people who solved similar stress are motivating, but personal details and unkind comments must never get through.
- **Decision:** Only solved plans can be shared. The AI drafts and anonymizes the post; the user edits it; a final AI check runs before publishing; comments are moderated the same way. The feed is read through database functions that never return user ids.
- **Alternatives:** Free posting (moderation risk), no community (less motivation).
- **Consequences:** Publishing needs the service role (users can't set `published` themselves). 10 example posts make the feed useful from day one.

---

## AI design

### 12. Structured outputs for everything the app reads
- **Context:** The app needs exact fields (scores, steps, citations), not prose.
- **Decision:** All non-chat calls use the Responses API with a strict JSON schema.
- **Consequences:** No fragile parsing. Schemas double as documentation of what each feature produces.

### 13. Code counts, the model interprets
- **Context:** Language models are bad at arithmetic and happily invent numbers.
- **Decision:** Weekly averages, deltas and counts are computed in code and given to the model as facts. The model only finds and explains patterns.
- **Consequences:** Numbers in the insights are always correct; the model's job is the part it's good at.

### 14. Citations by short label, validated in code
- **Context:** Every insight should link to the days behind it. Models garble long ids or invent them.
- **Decision:** Entries are shown to the model as `E1, E2 …` (and messages as `U1 …`, plans as `P1 …`). Code maps labels back to real ids, drops unknown ones, and drops findings with too few valid citations.
- **Consequences:** Every evidence chip in the app opens a real entry. The pattern is reused across features.

### 15. RAG with pgvector in the same database
- **Context:** The AI should remember similar past situations, not just the last three days.
- **Decision:** Embeddings live in Postgres (`pgvector`, HNSW index, cosine distance); the search is a SQL function under RLS.
- **Alternatives:** A separate vector database (a second system with its own access control to keep in sync).
- **Consequences:** A user can only ever find their own check-ins, enforced by the same RLS as everything else.

### 16. Topic chunks with small-to-big retrieval
- **Context:** One vector per check-in failed for long, multi-topic conversations ([lesson 1](lessons-learned.md#1-one-vector-per-conversation-dilutes-the-meaning)). One vector per message lacks context ("Maybe four hours.").
- **Decision:** The extraction that already runs splits each check-in into topics (category, title, summary, the user's words). Each topic gets a vector; the search finds the best topic, and the model gets the whole original conversation.
- **Consequences:** Much better recall at no extra AI call. Re-indexing is needed when the chunking changes.

### 17. The model decides when it's ready to make a plan
- **Context:** A "Make my plan" button from the start produced generic plans; a fixed number of questions felt robotic.
- **Decision:** The model appends a hidden `[[ready]]` marker once it knows the trigger, what's in the user's control and what they tried (allowed after 2 answers, forced after 5). The app strips the marker and shows the button.
- **Consequences:** Plans are based on real understanding. A simple, testable protocol between model and app.

---

## Reliability and operations

### 18. Saving a check-in in one transaction
- **Context:** Saving wrote to five places one after another; a failure in between left half a check-in, or an entry without its search index.
- **Decision:** All AI work (extraction, embeddings) first, then one Postgres function `save_checkin()` that does all writes in a single transaction, with the caller's rights (`security invoker`).
- **Alternatives:** Compensating deletes on failure (complicated and still racy). AI calls inside the transaction (holds locks for seconds).
- **Consequences:** All or nothing. The function is the single place that defines how a check-in is saved.

### 19. A daily AI quota that fails closed
- **Context:** A public demo link can be abused, and every AI call costs money.
- **Decision:** Before every AI call, a database function counts the call per user (80/day) and overall (4000/day). If the counter can't be checked, the request is refused. Plus a spending limit at OpenAI.
- **Consequences:** Costs are bounded even under abuse. A database problem makes the AI unavailable, deliberately.
- **Update (money layer):** The call counter was replaced by a budget in money (decision 28), because 80 calls can cost $0.80 or $20. "Fails closed" stayed.

### 20. Tracing with Langfuse, without an SDK
- **Context:** Without seeing inside requests, slow steps and silent failures stay invisible.
- **Decision:** Every request is a Langfuse trace with nested spans for database steps and AI calls. Spans are sent as OpenTelemetry JSON over HTTP in the background. Real users' text is masked; demo accounts are traced in full. Tracing **fails open**.
- **Alternatives:** The Langfuse SDK (another dependency in the Deno runtime, less visible). Logging only (no timeline, no token costs).
- **Consequences:** Latency, tokens, costs and errors per feature are visible. It already revealed a silent bug ([lesson 4](lessons-learned.md#4-a-silent-catch-hid-a-broken-feature)).

### 21. A web demo with a seeded persona
- **Context:** An interviewer won't install an app or write four weeks of check-ins.
- **Decision:** A web demo on Vercel. On desktop it shows the app in a phone frame with a pitch and a QR code. "Load the demo" fills a fresh anonymous account with Jonas: four weeks of check-ins, insights, plans and a community story, dated relative to today.
- **Consequences:** Every visitor gets their own isolated copy. Demo stories are private to their account (see [lesson 6](lessons-learned.md#6-shared-state-in-a-public-demo-needs-care)).

---

## Design

### 22. A calm design that doesn't look like a typical AI app
- **Context:** Blue-purple gradients and sparkles everywhere read as "generic AI". A stress app should feel calm and human.
- **Decision:** "Soft colour fields": ivory background, one colour per metric (clay for stress, indigo for sleep, sage for mood), DM Sans, rounded cards, gentle animations that respect reduce-motion. Sparkle marks only on AI-written content. No spinners: loading is a slowly breathing logo or soft dots, because a spinner signals hurry.
- **Consequences:** A recognisable look; the colours carry meaning across the app (the chart, the calendar, the insight cards).

---

## Money layer

Built for the step from a free demo to a paid subscription: one price, open-ended AI cost. The overview is in [money-layer.md](money-layer.md); the decisions given in advance (no separate billing service, no double-entry ledger, RevenueCat for payments, no Kafka) are listed there.

### 23. An output cap on every AI call
- **Context:** No call set `max_output_tokens`, so a single call had no upper cost bound. Output is the expensive side (gpt-5.5: $30 per 1M output tokens against $5 input), and reasoning tokens are billed as output without ever being shown.
- **Decision:** Every text call sends a cap per task (`_shared/llm/limits.ts`): 1,500 tokens for a chat reply up to 9,000 for Weekly Insights. The cap covers reasoning and the visible answer together, so it is sized for both: about 4× the largest output measured when the demo sessions were replayed with live calls. Reasoning effort can be set per task with a secret, but is not sent by default, so behaviour is unchanged. A response cut off by the cap (`status: "incomplete"`) is handled explicitly: a structured answer fails with a clear error (cut-off JSON is useless), a chat reply that already started simply ends, and a chat reply with no text at all becomes a JSON error the app shows. That last case needed one change: the function now waits for the first chunk before it starts the streamed response.
- **Alternatives:** One generous cap for everything (simple, but a chat reply would be allowed 12,000 tokens). Retrying a cut-off call with a higher cap (doubles the cost exactly when something is already wrong). Lowering the reasoning effort instead of capping (cheaper on average, but still no upper bound).
- **Consequences:** The worst case of a call is known before it starts: input tokens × input price + cap × output price. The budget (decision 28) builds on that. A cap that is too tight shows up as `incomplete` rows in the cost log, so it can be found and raised with a secret, without a deploy.

### 24. Money as whole micro-USD
- **Context:** Costs per call are tiny (an embedding call is around $0.000001) and add up over millions of calls. Floating-point numbers can't represent most decimal fractions exactly, so sums drift.
- **Decision:** All money is stored as a whole number of micro-USD (1 USD = 1,000,000 micro-USD) in `bigint` columns. Prices are micro-USD per 1M tokens. A call's cost is calculated with integer arithmetic and rounded **up** once per call. USD because OpenAI bills in USD; EUR appears only in reports, with an explicit exchange rate.
- **Alternatives:** `numeric` with fractions of a micro-USD (exact, but every consumer has to handle decimals). Cents (far too coarse: most calls would cost 0). Storing EUR (every row would depend on the exchange rate of its day).
- **Consequences:** Sums are exact. Rounding up means the log can only be slightly above OpenAI's bill, by at most 1 micro-USD per call (1 million calls: at most $1), never below it.

### 25. An append-only cost log with dated prices
- **Context:** Token usage was measured per call but only sent to Langfuse; the database never saw it. To know what a user or a feature costs, the numbers have to be in our own database, and they have to stay explainable after a price change.
- **Decision:** `ai_usage` gets one row per AI call (user, feature, task, model, input/cached/output/reasoning tokens, audio duration, cost, the price row used). Rows are only ever inserted: the server role has no update or delete right, and a trigger stops even the table owner. `model_prices` holds prices with `valid_from`/`valid_to`; a price change closes the old row and opens a new one, and a constraint makes overlapping prices impossible. The cost is calculated **in the database** when the row is written (`record_ai_usage`), from the price valid at that moment. Each call has a unique request id, so recording it twice stores it once. The old call-counter table that had the name `ai_usage` was renamed to `ai_daily_calls`.
- **Alternatives:** Calculating the cost in the Edge Function (prices would live in code and need a deploy to change). Updating a running total per user instead of logging calls (no way to explain or re-check a total). Taking costs from Langfuse (a third-party service would be the source of truth for money, and it is deliberately allowed to fail).
- **Consequences:** Any total can be re-derived from the rows. A model without a price row is still logged, with cost `null`, and shows up as "unpriced". Deleting an account keeps the cost rows but clears the user id. The log stores usage and cost only, never conversation content.

### 26. Money data is server-only, via the service role
- **Context:** Clients must never be able to write money data, or a manipulated client could erase its own costs or raise its own budget. Supabase offers two server-side patterns: `security definer` functions that a user may call, or the service role key that only Edge Functions hold.
- **Decision:** Billing tables have RLS on and **no policies**, and all rights on them and on their functions are granted to `service_role` only. Edge Functions write through one shared admin client (`_shared/billing/admin.ts`) and pass the user id from the verified login token.
- **Alternatives:** A `security definer` function callable by signed-in users, like the old `use_ai_quota()`. That worked for a counter that only ever goes up by one. For money, every parameter (cost, tokens, estimate) would have to be distrusted and re-validated inside the function, and one missed check is a way to write money data from a client.
- **Consequences:** A user's login is never enough to read or write billing data; this is tested. It fits the existing code: publishing a story and posting a comment already use the service role for writes users must not do themselves. The service role key becomes more important to protect; it stays a Supabase secret.

### 27. Cost recording beside tracing, not inside it
- **Context:** The adapters already report every finished AI call through one callback (`RecordCall`). Tracing listens there. But tracing is switched off without Langfuse keys and fails open by design.
- **Decision:** `metered()` wraps each function's handler and hands it a meter that is also the trace. Its `record()` forwards the call to tracing and writes it to the cost log. The write runs in the background (`EdgeRuntime.waitUntil`), is retried once, and never throws.
- **Alternatives:** Recording inside `tracing.ts` (cost data would depend on Langfuse being configured). Awaiting the write before answering (the user would wait for bookkeeping, and a database hiccup would break the feature). An outbox table with a worker (more moving parts than one insert needs).
- **Consequences:** Recording can't break or slow a request. If a write fails twice, the numbers are printed to the function log (`ai_usage_not_recorded`) and the daily reconciliation shows the gap against Langfuse and OpenAI. If the app disconnects mid-reply, the function keeps reading the model's answer to the end, because the token counts only arrive with the last event.

### 28. A budget in money: estimate first, correct after
- **Context:** The old limit counted calls: 80 per user and day. The cost report showed what that is worth: the same 80 calls cost $0.80 with ordinary chat turns and $20 with maximum-size messages, so a month of them is anywhere between $24 and $588. A limit on money has to count money. And it has to hold when many requests arrive at the same moment: if ten requests each check "is there budget left?" before any of them has paid, all ten pass.
- **Decision:** Each user has a budget per calendar month, and all users together a budget per day, in micro-USD (`billing_plans`, `billing_settings`). Each has one counter row with two numbers, `spent` and `pending`. A request goes through three steps. (1) **Admit**, before any AI call: one database function locks the user's row, works out the worst case of this request (request size + the feature's context allowance at the input price, the output caps at the output price), and admits it only if `spent + pending + worst case` stays within the limit; then it adds the worst case to `pending`. (2) **Record**: each finished AI call adds its real cost to `spent`, in the same transaction that writes the cost-log row. (3) **Release**, when the response is complete: the worst case is taken out of `pending` again. The row lock makes parallel requests wait their turn, so they can never get past a limit together. A failed call costs 0, so after its release it has used nothing. If the budget can't be checked, the request is refused (fails closed, as before).
- **Alternatives:** Check first, add the real cost afterwards (simple, but parallel requests all pass the check: the limit doesn't hold). A hold record per request with its own lifecycle, as payment systems do (exact, but more tables, an expiry job, and states to reconcile; ruled out in advance for this project). `select … for update` over the cost log and summing it on every request (correct, but slower with every row). A counter in Redis (fast, but a second system that has to agree with Postgres).
- **Consequences:** Two short database calls per request instead of one. The worst case is deliberately pessimistic (a token is at least one byte, so the request size in bytes bounds its tokens; real text needs about a quarter), which only matters close to a limit, where it refuses a little early. If a function crashes between admit and release, its estimate stays in `pending`: the safe side. The database drops such leftovers once a row has had no admission for 15 minutes. `spent` is a running total; the cost log stays the source of truth, and `ai_budget_resync()` rebuilds the counters from it. The day row for all users is one hot row; that is fine at this size and the first thing to change at 1,000× (see the interview notes).

### 29. Fair-use levels: a cheaper model before a pause
- **Context:** A hard stop at the budget punishes the most engaged users, in an app people open when they are stressed. No limit at all leaves the cost open-ended. Most heavy use is real use, not abuse.
- **Decision:** Three levels per user and month. **Normal**: the configured model (gpt-5.5). **Economy**, from a share of the budget on (free 50 %, subscriber 80 %): every text task moves to a cheaper model (`LLM_ECONOMY_MODEL`, default gpt-5.4-mini); the user sees no message and no limit. **Paused**, at 200 % of the budget or after more than 30 requests in a minute: the request is refused with a clear message (HTTP 429, `code: "ai_paused"`), which the app shows as it is. The numbers come from the cost report and live in `billing_plans`: free €1.00 a month, subscriber €3.00.
- **Alternatives:** Pausing at the budget (simple, but the typical heavy user would hit it mid-month). Lowering the reasoning effort instead of changing the model (measured: saves 18 %, against 89 % for the cheaper model). Shortening the context near the budget (saves input tokens, but changes what the AI knows about the user, and is harder to test). Charging extra for more usage (a product decision, and a second purchase flow).
- **Consequences:** In the replayed demo sessions the cheaper model cost 11 % of the main one and every feature worked with it; whether its answers are as good was not evaluated, so that is an open point before real users reach the economy level. With these numbers a subscriber can cost at most €6.00 a month, about what a €7.99 subscription brings in, and reaching that takes roughly 17× the typical usage. The burst rule stops scripts, not people: a person can't send 30 requests in a minute.

### 30. A subscription webhook is a signal; the state is read fresh
- **Context:** RevenueCat handles the payment with the App Store and Play Store and reports every change with a webhook: purchase, renewal, cancellation, failed payment, refund, expiry, transfer (22 event types today, and new ones may appear without notice). Its documentation makes no promise about order: a failed payment sends three events at the same moment, and an event that failed delivery is retried up to 80 minutes later, by which time newer events have arrived. If each event type changed our state by its own rule, a late "expired" could switch off a user who has just renewed.
- **Decision:** An event is only a signal that a user changed. The Edge Function `revenuecat-webhook` then asks RevenueCat for that user's current state (`GET /v1/subscribers/{id}`) and stores it in one row per user (`entitlements`), with the time RevenueCat's answer describes (`synced_at`). The database stores a state only if it is newer than the one it has. Whether a subscription is active is not stored at all: the row holds the dates (paid until, grace period until), and the budget compares them with the clock on every request. RevenueCat recommends this pattern itself ("we recommend calling the GET /subscribers REST API endpoint after receiving any webhook").
- **Alternatives:** One handler per event type (no extra API call, but 22 rules to keep right, wrong whenever events arrive out of order, and silent on new event types). Comparing event timestamps and ignoring older events (fixes the order, but still needs the per-type rules). No webhook at all, asking RevenueCat on every AI request (always current, but every AI request would wait for a second service and fail with it). Trusting the app to say "I'm subscribed" (a client could simply claim it).
- **Consequences:** The order and the type of events no longer matter, and an event type invented next year works on its first day. An expiry needs no event: when the paid period ends, the dates say so. The price is one API call per event, and a dependency: if RevenueCat's API is down, the event is kept as failed and the webhook answers 500, so RevenueCat delivers it again. A user who cancels stays a subscriber until the paid period ends; a refund of the latest purchase ends access at once (the row carries `refunded_at`, and the database checks it beside the dates). Sandbox purchases (test builds) don't count unless `REVENUECAT_ALLOW_SANDBOX=true`. The webhook has no user login (`verify_jwt = false`); it checks RevenueCat's Authorization value, and its signature if signing is switched on, and refuses everything while neither secret is set.

### 31. An inbox table makes each webhook event count once
- **Context:** RevenueCat delivers at least once: the same event can arrive twice, and two deliveries can arrive at the same moment. Each event has an id that stays the same across retries.
- **Decision:** Every event is first stored in `revenuecat_events` with its id as the primary key; a second insert of the same id does nothing. Then the event is claimed with one `update … where status in ('received', 'failed')`, which the database lets exactly one caller win. Only the winner handles it. A handled event answers 200 at once on every later delivery; one that is being handled right now answers 409 so RevenueCat comes back later; one that failed is handled again on the next delivery. A claim older than two minutes counts as abandoned (the function died) and can be taken over.
- **Alternatives:** No dedupe, because reading the fresh state is harmless to repeat (true for the state, but every duplicate would cost an API call, and nothing would show which events arrived, failed, or were ignored). A unique index and "insert, on conflict stop" without a status (stops duplicates, but a failed event could never be retried: it would look "already seen"). A queue with workers (the right tool for heavy asynchronous work; here the work is one HTTP call and one upsert within RevenueCat's 60-second limit).
- **Consequences:** The inbox is also the audit trail: what arrived, when, how often it was tried, and why something was ignored. The stored event leaves out `subscriber_attributes` (free-form customer data such as an email that we don't need). The function answers only after the work is done, so RevenueCat's own retries are the retry mechanism; after its five attempts a failed event stays in the inbox as `failed`, where the daily job (`billing-daily`) handles it again from the stored copy.

### 32. The Supabase user id is the RevenueCat customer id
- **Context:** A webhook must say which account it is about. RevenueCat identifies customers by an "app user id" that the app sets, or by an anonymous id of its own (`$RCAnonymousID:…`) if the app sets none. Destress AI accounts are anonymous by default (decision 5): the account lives on the device and has no email.
- **Decision:** The app configures RevenueCat with the Supabase user id (a random UUID, which is what RevenueCat asks for: unique and not guessable) and never with an anonymous RevenueCat id. The webhook accepts an event only if one of its ids (current, first, aliases, or either side of a transfer) is the UUID of an existing account; everything else is stored and marked as ignored.
- **Alternatives:** RevenueCat's anonymous ids plus a mapping table (a second identity to keep in sync, for no gain). An email as id (RevenueCat advises against it, and anonymous accounts have none). Passing the user id as a subscriber attribute (attributes are free-form and can be set by the client; the id is what the stores' receipts are bound to).
- **Consequences:** The limitation of anonymous accounts stays, and money makes it matter more. The subscription belongs to the Apple or Google account; the app account belongs to the device. After a reinstall or on a new phone the user gets a new, empty app account. "Restore purchases" then moves the subscription to it (RevenueCat's default, "transfer to new app user id"); the `TRANSFER` event names both accounts and both are synced, so only one account is a subscriber at a time. What does not move is the user's data, and that is the same gap as before: only linking an email to the account (already planned in decision 5) closes it. Two smaller effects: a new account starts with a fresh monthly budget (the daily limit for all users bounds what that can cost), and a purchase made before the app has told RevenueCat the user id arrives under an anonymous id and is ignored until the SDK identifies the user, which is why the app must configure the SDK with the id from the start. The RevenueCat SDK itself is not in the app yet (it needs a native build and store products); the server side is complete and tested with fixtures.

### 33. A daily reconciliation that reports and never corrects
- **Context:** The cost log is written by our own code, so it can be wrong without anyone noticing: a write that failed twice, a price that changed at OpenAI but not in `model_prices`, a code path that calls the AI without `metered()`, or an API key used by someone else. Two other parties count the same calls independently: Langfuse receives a trace of every call, and OpenAI sends the bill.
- **Decision:** Once a day the job `billing-daily` takes yesterday (UTC) and compares our totals per model with three sources: Langfuse (number of calls, tokens, the cost Langfuse works out from its own price list), OpenAI's usage API (requests, input and output tokens, seconds of audio) and OpenAI's costs API (the amount for the day). Each number may deviate by a small tolerance (for example 200 tokens or 1 %, one cent or 2 %), because a call that runs across midnight is counted on different days by different systems, and a bill is rounded differently from single calls. Everything beyond that becomes a row in `reconciliation_differences` with both numbers. Nothing is corrected automatically. Each source gets a status per day: ok, differences, failed (the source couldn't be read) or skipped (no key configured).
- **Alternatives:** Trusting our own log (the one number that decides the margin would have no second opinion). Taking the cost from OpenAI's costs API instead of calculating it (it has no user and no feature, and arrives a day late: no budget could work with it). Correcting our log from the other side automatically (it would hide exactly the bugs the comparison exists to find, and the log is append-only on purpose). Comparing every single call by request id (exact, but neither API offers it in bulk; daily totals per model find the same problems).
- **Consequences:** An empty differences table means three independent counts agree, which is a strong statement for one cheap job. A difference names the day, the model and the number, which is usually enough to find the cause; a model that only OpenAI knows, or usage on a day our log is empty, points at a leaked key. The comparison needs an OpenAI Admin key (the normal key can't read usage); without it the two OpenAI comparisons are recorded as skipped, not as fine. Two things could only be checked against the documentation, not against the live services: which sign-in Langfuse's metrics API accepts (its own pages disagree; the job tries both) and whether Langfuse's input-token number includes cached tokens (so only the token total is compared). Langfuse prices calls with its own list; a model it has no price for shows up as a cost difference every day until a price is added there. The same job also handles RevenueCat events that are still open in the inbox (decision 31). Scheduling it is a deployment step (one `pg_cron` line, shown in money-layer.md); nothing was scheduled or deployed here.

### 34. Owner statistics as database functions, read with a script
- **Context:** A price can only be set, and later defended, with numbers about real usage: what each feature costs, how unevenly cost is spread across users, and whether a subscriber brings in more than they cost. The cost report answers this with assumptions; after launch the cost log holds the real answer. The numbers are for the owner only.
- **Decision:** Seven SQL functions over the cost log and the RevenueCat inbox, each for a period (`stats_cost_by_feature`, `stats_cost_per_user`, `stats_user_distribution` with median, percentiles and the share of the top 10 %, `stats_margin_per_user`, `stats_margin`, `stats_daily_cost`), callable by the service role only. A script (`npm run stats`) prints them as one short report. Revenue comes from the prices in RevenueCat's purchase and refund events, reduced by the tax and commission percentages RevenueCat sends with each event (view `revenuecat_revenue`); a payment counts on the day it was made.
- **Alternatives:** An admin screen in the app (a second front end, and an "owner" role inside a product whose accounts are anonymous). A BI tool on the database (a good next step; these functions would be its queries). Materialized daily summary tables (needed once the cost log has millions of rows; today a month is a few thousand rows and a plain query takes milliseconds). Revenue from the App Store's financial reports (the exact numbers, but monthly, per country, and without users).
- **Consequences:** No new service and no new login: whoever holds the service role key can read the statistics, nobody else can. The functions see counts, tokens and money only; conversation text isn't in the tables they read. The proceeds are an estimate (RevenueCat calls its tax and commission percentages estimates), good for a margin per user, not for bookkeeping. The margin is after AI cost only: hosting and the stores' yearly fees are not in it. Calls of deleted accounts stay in the totals but not in the per-user numbers. For a local impression before there are real users, `npm run seed:stats-demo` writes a simulated month, and the report says clearly when it contains simulated calls.

### 35. Apple's refund requests: answered from real usage, only with consent
- **Context:** When a customer asks Apple for a refund, Apple may ask the developer for "consumption information" (notification `CONSUMPTION_REQUEST`) and expects the answer within 12 hours; then Apple decides. An AI subscription is the case this exists for: a user can use a month of expensive AI in a week and ask for all the money back. Apple's rules: answer only if the customer consented to sharing the data, otherwise don't answer at all; for auto-renewable subscriptions no consumption percentage may be sent (Apple derives it from the elapsed time).
- **Decision:** An Edge Function `apple-notifications` receives App Store Server Notifications. It verifies Apple's signature and certificate chain (pinned to the root configured in `APPLE_ROOT_CA_SHA256`), stores each notification once, and for a `CONSUMPTION_REQUEST` prepares the answer from what the database knows: has the user consented (`refund_data_consents`), is a subscription on record, and how much AI did they use since the purchase (counts and cost from the cost log). The rule: not delivered (no subscription on record, or most AI calls failed) or never used → refund in full; used a little → refund the unused part; used at least half of a month's AI budget → decline. The prepared body, the numbers behind it and the deadline are stored in `apple_consumption_requests`. It is sent only if `APPLE_SEND_CONSUMPTION=true` and an App Store Connect API key is configured; the default is to prepare and not send.
- **Alternatives:** Not answering (Apple decides without our view; the default today). RevenueCat's "Refund Control", which answers for us with a fixed preference (no code, but it knows nothing about usage, and it would answer for users who never consented). Apple's server library for the signature check (the standard choice on Node; here the check is about 150 lines on the Web Crypto API, with no dependency that has to work inside the Edge runtime). Always declining (unfair to users who paid and got nothing, and Apple weighs the developer's history).
- **Consequences:** The answer rests on facts the user could check, and on nothing they said in the app. Without a consent screen in the app nobody has consented, so today every request ends as `no_consent` and nothing would be sent: the screen (one switch, one sentence) is the missing piece and a product decision. The thresholds are a first proposal, in one function (`consumptionAnswer`). The signature check covers the chain (exactly three certificates), the validity dates, the pinned root and Apple's purpose markers on the signing certificate and the intermediate, like Apple's own library; it does not check certificate revocation, which the library can. (The markers were added after a review: without them any certificate under Apple's root would have counted.) An app has one notification URL and RevenueCat normally owns it, so in production this function would receive the notifications forwarded by RevenueCat; whether RevenueCat forwards them unchanged was not verified. Everything was tested with a throwaway certificate chain and fixtures; no notification from Apple and no Apple key were involved, and nothing was sent.

### 36. Cost alerts with a robust score, and a forecast with a range
- **Context:** The budget limits a single user. It does not notice when the whole picture shifts: a prompt change that doubles the tokens of every call, a feature that suddenly runs ten times as often, a day on which nothing works. The owner would see it on the bill, a month later. And "what will this month cost?" is the first question before any price change.
- **Decision:** The daily job checks yesterday three ways: the total AI cost and each feature's cost against the 28 days before, and each user against the other users of that day. The measure is the robust z-score: the distance from the median, counted in median distances (`0.6745 × (value − median) / MAD`), with the usual threshold of 3.5 (6 for single users). An alert also needs a minimum amount ($1 for the total and for a user, $0.50 for a feature) and at least seven days of history. A day far below usual is reported too. Alerts are stored (`cost_alerts`), written to the function log, and posted to a webhook if one is configured. The same job forecasts the month: the days so far plus the remaining days, each drawn at random from the days so far, 2,000 times; the middle result is the expectation, the 10th and 90th percentile the range (`cost_forecasts`).
- **Alternatives:** A fixed threshold ("alert above $50 a day": simple, but wrong the moment usage grows, and it says nothing about features or users). Mean and standard deviation (one earlier spike raises both and hides the next one; a unit test shows exactly that). A seasonal model or a library such as Prophet (the right tool with a year of data and weekly patterns; with a few weeks of history it would fit noise). The provider's own spending alerts (a good second line, but they know one number per month and nothing about features or users).
- **Consequences:** No thresholds to maintain as the product grows: "unusual" is always relative to the recent past. The minimum amounts keep the first weeks quiet. A spike does not hide the next one, and the day after a spike is not reported again. The forecast assumes the rest of the month looks like its beginning: with growing usage the range is too narrow and the expectation too low, and a weekly rhythm isn't modelled. One extreme day in the history shows up as a wide upper range, which is the honest answer. The thresholds are constants in `_shared/billing/anomaly.ts`; they are textbook defaults, not tuned on real data.

### 37. The money layer lives in Postgres and the Edge Functions, not in a service of its own
- **Context:** This one was decided before the build and shaped all the others (23–36), so it is written down last. Metering and billing are often a separate system: a gateway in front of the model provider (LiteLLM), a usage-metering service (OpenMeter), a ledger service, a queue between them. Destress AI is one app with one database, built and run by one person.
- **Decision:** No new service, no queue, no ledger product. The limits, the cost log, the subscription state and the reports are tables and functions in the same Postgres database; the code that uses them is a wrapper (`metered()`) around the existing Edge Functions and three small functions of their own (`revenuecat-webhook`, `apple-notifications`, `billing-daily`). Payments stay with RevenueCat and the stores; we only read what they report.
- **Alternatives:** A gateway such as LiteLLM (budgets and logging out of the box, but a server to host and secure, and it sits in the path of every call). A metering service such as OpenMeter (built for usage-based billing of many customers and events; here the "bill" is a monthly cap). RevenueCat's virtual currency (credits the user buys and spends; it fits selling prepaid credits, not a fair-use limit inside a flat subscription, and the balance would live outside the database that decides each request). A double-entry ledger with a hold per request (needed when prepaid money is spent; too much for a budget counter).
- **Consequences:** The budget check, the cost row and the counter update happen in database transactions, so there is nothing to keep in sync and nothing extra to deploy, pay for or monitor. The cost: every AI request takes a short lock on two counter rows, one of them shared by all users; that row is the first thing that would need to change at a much larger scale (the interview notes go through 10× and 1,000×). And everything is specific to this app: a second product would need the code copied or extracted.

### 38. The estimate's input size is enforced before the call
- **Context:** The budget reserves a request's worst case before it runs (decision 28). The worst case of the input was "request body + an allowance for what the server adds", and the allowance was a measured value times four. A review showed that this was an assumption, not a bound: the server adds stored text the user can write (the profile's memory, titles and summaries of past entries), and nothing limited its size. A user could store a megabyte of "memory" and send parallel requests, each reserved at about 9 cents and each costing about a dollar: roughly $30 against a limit of $2.16.
- **Decision:** The allowance is counted in bytes (a token is at least one byte, so bytes bound tokens) and enforced at the one place every text call passes: the OpenAI adapter measures instructions, messages and schema and asks the request's meter whether that still fits in what was admitted. If not, the call is not sent; it is logged as a failed call with cost 0 and the app gets HTTP 413 with a sentence to show. The allowances are about four times what the full demo account needs: 32,000 bytes for chat prompts and the check-in record, 40,000 for a plan, 120,000 for Weekly Insights.
- **Alternatives:** Length limits on every user-writable column (a migration on the app's tables, and the next new column would reopen the hole). Truncating stored text when building prompts (a silent change of what the AI sees, in six places, and still no guarantee). Counting real tokens before the call (exact, but a tokenizer in the Edge runtime for every call; bytes are a sufficient bound and cost nothing). Estimating from the stored text's size at admission (the admit call would have to load everything the handler loads later).
- **Consequences:** The reservation is now a true upper bound of what a request can cost, whatever is stored. Estimates are larger than before (a chat request reserves about 21 cents instead of 9), so fewer parallel requests of one user fit and a user is paused up to one estimate earlier; the real cost recorded afterwards is unchanged. A real user with unusually long entries could meet the 413 where the request ran before; the log line `ai_input_too_large` shows feature and sizes, and the allowance is one number per feature.

### 39. A model without a price still counts against the budget
- **Context:** The cost of a call is calculated in the database from the price row of its model. If no row matches (a new model was configured and the price row forgotten), the cost is unknown. The first version stored `null` and added nothing to the counters: with one forgotten row, no budget, no pause and no daily limit would ever have tripped. The lookup also matched by prefix, so "gpt-5.5-pro" would have been priced as "gpt-5.5", at a sixth of its real price.
- **Decision:** The log keeps saying the truth: cost `null`, reported as "unpriced" by the reconciliation. The budget is charged anyway, at the highest current price of any model for each kind of token, both in the estimate and when the call is recorded; rebuilding the counters from the log does the same. A price row matches its model and dated snapshots of it (`-YYYY-MM-DD`), nothing else.
- **Alternatives:** Refusing calls to models without a price (safe, but a forgotten row would take the AI down instead of making it look expensive). Storing the fallback amount as the cost (the log would contain a number nobody was billed, and the reconciliation could no longer tell "unknown" from "known"). A default price in configuration (one more number to keep current; the highest known price needs no upkeep).
- **Consequences:** Forgetting a price row makes users reach their limits too early instead of never: an error that is noticed and harmless to the bill. Until the row is added, the statistics undercount (they sum the log's cost) while the budget overcounts; the reconciliation names the model. A test price row left open in a local database raises the fallback there; on a real project only real prices exist.
