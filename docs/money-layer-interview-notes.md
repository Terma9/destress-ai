# Money layer: likely interview questions, short honest answers

For preparing to talk about this work. Each answer is what I would say in about half a minute; the details are in [money-layer.md](money-layer.md) and [decisions.md](decisions.md) (records 23–39). Numbers marked "measured" come from live calls recorded in the cost log; everything else about RevenueCat, Apple and the usage APIs was tested with fixtures only.

## The design

**In one minute: what is the money layer?**
Every AI request first asks the database "may this run, and on which model?". Every AI call is capped, and afterwards its real cost is written to a log. Subscriptions from RevenueCat decide how big a user's budget is. Once a day a job compares our numbers with OpenAI's and Langfuse's and warns about unusual days. All of it is tables and functions in the existing Postgres database and a wrapper around the existing Edge Functions.

**Why no separate service?**
Because there is nothing a service would do better at this size. The budget check, the cost row and the counter update need to agree with each other; inside one database they are transactions, across services they are a synchronisation problem. One person runs this app: a second system means a second deploy, a second set of secrets and a second thing to monitor. I would split it out when a second product needs the same budget, or when the shared counter row becomes a bottleneck (see the scale question).

**Why not LiteLLM, OpenMeter, or RevenueCat's credits?**
- *LiteLLM* is a gateway with budgets and logging built in. It is a good choice with many models and teams. Here it would be a server to host that sits in the path of every call, to replace about 470 lines of TypeScript and one migration that already live next to the data.
- *OpenMeter* meters events for usage-based billing: many customers, invoices per usage. I don't bill per usage; I enforce a monthly cap inside a flat subscription.
- *RevenueCat's virtual currency* is for credits a user buys and spends. That is a different product ("buy 100 messages"). And the balance would live at RevenueCat, while the decision "may this request run" has to be made in my database in a few milliseconds.

I would look at them again if the product changed: credits for sale → a ledger and RevenueCat's currency; many models and providers → a gateway.

**Why is the limit in money and not in requests or tokens?**
A request can cost $0.0001 (an embedding) or $0.14 (a long check-in). The old limit of 80 requests a day allowed about $24 a month of normal chatting, and much more with large messages (cost report, "the abusive case"). Tokens are closer, but input, cached input and output have different prices, and prices change. Money is the thing I actually want to limit.

**Why whole micro-USD and not decimals or euros?**
OpenAI bills in dollars, and a single call often costs less than a cent. Micro-dollars as integers add up exactly, however many rows. Euro is for people: it appears only in reports, with the exchange rate and its date written next to it.

**Why is the cost log append-only?**
It is the record the budget, the statistics and the reconciliation are built on. If rows could be changed, none of them could be trusted, and a bug could quietly rewrite history. A wrong price is fixed by adding a price row with a start date; old rows keep the cost that was true when they were written.

## Correctness

**How do you prevent overspending under concurrency?**
The check and the reservation are one database transaction. `ai_budget_admit()` locks the user's counter row (`select … for update`), checks *spent + pending + this request's worst-case cost* against the limit, and adds that worst case to `pending` before it releases the lock. A second request of the same user waits for the lock and then sees the first one's reservation. After each call the real cost is added to `spent`, and at the end the reservation is removed. The test fires 30 requests at once for several users and checks that exactly as many are admitted as fit; through the real functions, 12 parallel chat requests gave 3 answers and 9 pauses.

**Why "estimate first, correct after" instead of a hold per request, like a card payment?**
A hold per request is a row to create, find, settle and expire. Two numbers per user (`spent`, `pending`) do the same job for a budget. The price: I can't see single reservations, and a crashed request leaves its estimate behind. That is cleared 15 minutes after the user's last request.

**What if the estimate is wrong?**
It is built so it can only be too high, and that is enforced, not assumed. The output is bounded by the cap. The input is bounded in bytes (a token is at least one byte): the request body's size plus a fixed allowance for what the server adds. Just before a call is sent, the prompt's real size is compared with that; a larger prompt is not sent. My first version only assumed the allowance. A review found the hole: part of the prompt is stored text the user can write (their "memory"), so someone could store a megabyte there and each request would cost about a dollar against a reservation of nine cents. Too high only matters for seconds, until the reservation is removed; the effect is that a user very close to the pause point is refused slightly early.

**What did the review of your own work find?**
I had two independent reviews run on the finished branch, one on the budget path and one on the webhooks. The three findings that mattered: the estimate hole above; a model without a price row was logged with cost "unknown" and therefore never counted against any budget (now it is charged at the highest current price); and my Apple signature check accepted any certificate under Apple's root, not only the ones Apple marks for App Store signing (now it checks the same markers as Apple's library). All three had tests that passed, because the tests checked what I had thought of. Each fix has a test now that fails without it.

**What happens if recording a cost fails?**
The user still gets the answer; recording runs in the background. It is retried once with the same request id, which is unique in the table, so a retry can never count twice. If that fails too, a log line `ai_usage_not_recorded` carries all the numbers, and that cost is missing from the user's budget. The next day's reconciliation shows our total below OpenAI's. So a lost row costs a little accuracy for one user and is visible the next day. I chose that over making every answer wait for a database write, or failing a paid-for answer because bookkeeping failed.

**And if the budget check itself fails?**
Then the request is refused with a 503 before any AI call. Cost protection fails closed; tracing fails open. The opposite would mean a database problem turns into unlimited spending.

**What if a webhook arrives twice? Or late, or out of order?**
Twice: the event id is the primary key of an inbox table. The second copy finds its id and is answered 200 without doing anything. Late or out of order: I never apply what the event says. An event only means "something changed for this user"; the function then asks RevenueCat's API for the current state and stores that, and only if it is newer than what is stored. RevenueCat recommends exactly this. So the order of events can't matter.

**What if RevenueCat's API is down when the webhook comes?**
The event is stored and answered with 500, so RevenueCat retries (five times within about 80 minutes). After that the daily job picks up open events, up to 20 attempts. Until then the user keeps the state we last knew.

**How do you know the cost numbers are right?**
Three ways. The cost is calculated in one place (a database function, from dated price rows), and the tests check it against hand-calculated values. The daily reconciliation compares our tokens and dollars per model with OpenAI's usage and costs API and with Langfuse; differences beyond a small tolerance are stored. And the cost report was built from the log after live calls: tonight's $2.02 of real spending was read from the log, not estimated. What I have not done: run the reconciliation against the real APIs. It is tested with fakes built from the documented formats.

**How was this tested without spending money?**
The Edge Functions run for real on the local Supabase stack, but they talk to local fakes of OpenAI, RevenueCat, OpenAI's usage API and Langfuse that answer in the documented formats with fixed numbers. 322 checks run against that stack and 130 unit tests run in Deno, all free and repeatable. Live calls were used only to measure: the cost report, one quality comparison, and the app's original test suites.

## Product and business

**What does a user cost, and does the subscription pay?**
Measured: a short check-in $0.077, a long one $0.139, Weekly Insights $0.085. Assumed usage on top: a typical user about €2.06 a month, a heavy one about €4.96. Of €4.99 about €3.56 arrive after VAT and a 15 % store commission. So the typical user leaves about €1.50, and the heavy user costs more than they pay. That is why subscribers also have a budget (€3.00 of AI a month) and move to a cheaper model near it. The usage profiles are my guesses; the first month of real data replaces them.

**Why a cheaper model before a pause?**
A pause is the worst experience in a stress app: someone opens it on a bad evening and is told they are over their limit. The cheaper model costs about 11 % (measured) and every feature works with it. A pause only comes at twice the budget, which is abuse or a script, not a person. The honest gap: I measured the cheaper model's cost, not its quality.

**Where does the money go, and what would you optimise first?**
49 % of the cost is input tokens (measured), because every chat turn sends the system prompt, the memory and past entries again. Reasoning is 26 %. So prompt caching is the bigger lever: put the fixed part of the prompt first so it gets the cached price, a tenth of the normal one. I did not do it because it changes prompts and would need a quality check. Low reasoning effort saves 18 % overall; on eight test cases the extraction was just as correct, but eight cases can only show a collapse.

**How do you handle refund abuse?**
On iOS a user can use a month of AI in a week and ask Apple for a refund. Apple asks the developer for usage information and decides within 12 hours. I prepare the answer from facts in the database: was the subscription granted, did calls fail, how much of a month's AI budget was used. Apple's rule is that I may only answer if the user consented to sharing this, so there is a consent table and no answer without a row in it. Today the app has no consent screen, so nothing would be sent; and the sending itself is switched off and was never tried against Apple.

**How would you notice a cost problem before the invoice?**
Three layers. The budget stops a single user. The global daily budget stops everything at €25 a day. And the daily job compares yesterday with the last four weeks, per total, feature and user, using the median and the median deviation, so one earlier spike doesn't hide the next. It also forecasts the month with a range. The thresholds are textbook defaults, not tuned on real data.

## Scale

**What would change at 10× the users?**
Very little. More rows in the cost log (one per AI call, a few hundred bytes), which Postgres handles for a long time; I would add monthly partitions so old months can be archived. The global daily budget and the alert thresholds need new numbers. The statistics functions scan the log for their period, which is fine for a month of data at that size.

**And at 1,000×?**
Three things break, in this order.
1. *The shared counter row.* Every AI request locks one row for all users for the global daily budget. At hundreds of requests a second that row is a queue. I would replace the exact global check with an approximate one: a counter in memory or Redis that is flushed in batches, or a budget split over several rows. The per-user row is not a problem: a user only competes with themselves.
2. *Reading the log directly.* Statistics and alerts would need daily summary tables filled by the job, instead of scanning raw rows.
3. *Work done inline.* The webhook handler calls RevenueCat while the request is open. At that volume I would only store the event and let a queue with workers process it.
At that size there is also real money in negotiated prices and the batch API for work that can wait, such as Weekly Insights. And probably a team, which is when a separate service starts to pay for itself.

## What I would say about the limits

**What is not finished?**
- RevenueCat: the server side is done and tested with fixtures. There is no RevenueCat project, no SDK in the app and no paywall yet.
- Apple: prepared and tested with a test certificate chain. Never run against Apple; no consent screen.
- Reconciliation: tested against fakes. The first run against the real APIs has to be watched, because two details of Langfuse's API are documented in two ways.
- Nothing is deployed. The daily job is not scheduled; that is one `pg_cron` statement.
- The usage profiles, budget numbers and thresholds are first proposals.

**What would you do differently, or next?**
Next: prompt caching (the biggest cost lever), a real eval set before switching on low effort or relying on the cheaper model, and the paywall with the consent switch. Differently: I would have set `auto_expose_new_tables = false` on the local stack from the first hour. The hosted project needs an explicit grant for every table and function, the local default doesn't, and I only made them match at the end. Everything passed, but a missing grant would have shown up in production first.

**What did the tests find that you would have missed?**
The burst counter reset itself when two requests of one user arrived in a certain order; only the concurrency test showed it. Rebuilding the local database with production-like grants showed that the local default had been hiding whether every grant was there. And running the app's older suites showed that four of them describe an earlier version of the app, which is now written down instead of assumed.
