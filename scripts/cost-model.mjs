/**
 * Writes docs/cost-report.md from the measured replay files
 * (docs/cost-report/replay-*.json, made by scripts/replay-sessions.mjs) and
 * the assumptions below. No AI calls, no database: it only does arithmetic,
 * so the report can be regenerated any time and always matches its inputs.
 *
 * Run: npm run report:cost
 *
 * Money is handled in whole micro-USD (1 USD = 1,000,000) until it is printed.
 */
import { readFileSync, writeFileSync } from 'node:fs';

// ─── Assumptions (everything here is "assumed"; change and re-run) ───────

/** ECB euro reference rate of 2026-12-11: 1 EUR = 1.0820 USD. Source: https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml */
const USD_PER_EUR = 1.082;
const FX_SOURCE = 'ECB euro reference rate of 2026-12-11';
const VAT = 0.19; // German VAT, included in the store price
const COMMISSION = 0.15; // App Store Small Business Program / first $1M; the standard rate is 30 %
const PRICES_EUR = [4.99, 7.99, 9.99];

/** Sessions per month for each kind of user. Keys are the replayed sessions. */
const PROFILES = {
  light: { 'checkin-short': 8, 'weekly-insights': 2, search: 1, voice: 2 },
  typical: { 'checkin-short': 15, 'checkin-resume': 3, 'checkin-long': 2, 'weekly-insights': 4, 'calm-now': 2, 'stress-solving': 1, 'plan-update': 1, search: 3, community: 1, voice: 10 },
  heavy: { 'checkin-short': 15, 'checkin-resume': 10, 'checkin-long': 15, 'weekly-insights': 4, 'calm-now': 8, 'stress-solving': 4, 'plan-update': 6, search: 10, community: 3, voice: 45 },
};
const PROFILE_TEXT = {
  light: 'Checks in twice a week, reads the Weekly Insights every other week.',
  typical: 'Checks in on 20 days, a few of them longer; one acute moment every other week; one plan a month.',
  heavy: 'Checks in every day, half of the days at length, mostly by voice; uses Calm Now twice a week and makes a plan every week.',
};
const SESSION_TEXT = {
  'checkin-short': ['Short check-in', 'the AI opens, 3 answers, finish'],
  'checkin-resume': ['Check-in reopened', 'same day, 2 more answers, finish again'],
  'checkin-long': ['Long check-in', '8 answers about several topics, finish'],
  'weekly-insights': ['Weekly Insights', 'one analysis over 4 weeks of entries'],
  'calm-now': ['Calm Now', '6 messages in an acute moment'],
  'stress-solving': ['Stress Solving', 'problem, 4 answers, "Make my plan"'],
  'plan-update': ['Plan update', 'one update, a new plan version'],
  search: ['Search', '2 searches by meaning'],
  community: ['Community', 'preview a post, publish it, 1 comment'],
  voice: ['Voice input', '2 voice messages, about 10 s each'],
};

/** Prices per 1M tokens in micro-USD, as in model_prices (verified 2026-12-14, https://developers.openai.com/api/docs/pricing). */
const PRICE = {
  'gpt-5.5': { input: 5_000_000, cached: 500_000, output: 30_000_000 },
  'gpt-5.4-mini': { input: 750_000, cached: 75_000, output: 4_500_000 },
};

/** The limits the old call counter and the input validation allow (for the abusive case). */
const OLD_CALLS_PER_DAY = 80;
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 4000;
const CHARS_PER_TOKEN = 4; // rule of thumb for English text
const CHAT_CAP = 1500; // max_output_tokens of a chat reply (limits.ts)

/** The budget settings chosen from these numbers (item 4). EUR per month. */
const BUDGET = { free: 1.0, subscriber: 3.0, economyAt: { free: 0.5, subscriber: 0.8 }, pauseAt: 2.0, globalPerDay: 25 };

// ─── Measured input ──────────────────────────────────────────────────────

const load = (label) => JSON.parse(readFileSync(`docs/cost-report/replay-${label}.json`, 'utf8'));
const runs = { default: load('default'), low: load('low'), economy: load('economy') };
const sessionOf = (run, name) => run.sessions.find((s) => s.session === name);
const isText = (call) => call.task === 'chat' || call.task.startsWith('json:');

const sessionCost = (run, name) => sessionOf(run, name).cost_micro_usd;
const profileCost = (profile, run) => Object.entries(PROFILES[profile]).reduce((sum, [name, n]) => sum + n * sessionCost(run, name), 0);

// ─── Formatting ──────────────────────────────────────────────────────────

const usd = (micro, digits = 2) => `$${(micro / 1_000_000).toFixed(digits)}`;
const eur = (value, digits = 2) => `€${value.toFixed(digits)}`;
const microToEur = (micro) => micro / 1_000_000 / USD_PER_EUR;
const pct = (share, digits = 0) => `${(share * 100).toFixed(digits)} %`;
const sum = (list, key) => list.reduce((total, item) => total + (typeof key === 'function' ? key(item) : item[key]), 0);
const LEFT = new Set(['What happens', 'Why', 'That is …']);
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map((h, i) => (i === 0 || LEFT.has(h) ? '---' : '---:')).join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
const proceedsEur = (price) => (price / (1 + VAT)) * (1 - COMMISSION);

// ─── Numbers ─────────────────────────────────────────────────────────────

const names = Object.keys(SESSION_TEXT);
const allCalls = (run) => run.sessions.flatMap((s) => s.calls);
const textCalls = (run) => allCalls(run).filter(isText);
const total = (run) => sum(run.sessions, 'cost_micro_usd');

const d = runs.default;
const text = textCalls(d);
const inputCost = sum(text, (c) => Math.ceil(((c.input_tokens - c.cached_input_tokens) * PRICE['gpt-5.5'].input + c.cached_input_tokens * PRICE['gpt-5.5'].cached) / 1_000_000));
const textCost = sum(text, 'cost_micro_usd');
const reasoningCost = Math.round((sum(text, 'reasoning_tokens') * PRICE['gpt-5.5'].output) / 1_000_000);
const visibleCost = textCost - inputCost - reasoningCost;
const cachedShare = sum(text, 'cached_input_tokens') / sum(text, 'input_tokens');
const notOk = (run) => allCalls(run).filter((c) => c.status !== 'ok').length;

// By kind of call (default run)
const kinds = new Map();
for (const c of allCalls(d)) {
  const key = c.task === 'chat' ? `chat reply (${c.feature})` : c.task;
  const k = kinds.get(key) ?? { n: 0, input: 0, cached: 0, output: 0, reasoning: 0, cost: 0, maxOutput: 0 };
  k.n++; k.input += c.input_tokens; k.cached += c.cached_input_tokens; k.output += c.output_tokens; k.reasoning += c.reasoning_tokens; k.cost += c.cost_micro_usd;
  k.maxOutput = Math.max(k.maxOutput, c.output_tokens);
  kinds.set(key, k);
}
const lowKinds = new Map();
for (const c of allCalls(runs.low)) {
  const key = c.task === 'chat' ? `chat reply (${c.feature})` : c.task;
  const k = lowKinds.get(key) ?? { n: 0, reasoning: 0, cost: 0 };
  k.n++; k.reasoning += c.reasoning_tokens; k.cost += c.cost_micro_usd;
  lowKinds.set(key, k);
}

const monthly = Object.fromEntries(Object.keys(PROFILES).map((p) => [p, {
  default: profileCost(p, runs.default),
  low: profileCost(p, runs.low),
  economy: profileCost(p, runs.economy),
}]));

// The abusive case: what the old limit of 80 calls a day lets through.
const chatTurns = allCalls(d).filter((c) => c.task === 'chat');
const avgChatTurn = Math.round(sum(chatTurns, 'cost_micro_usd') / chatTurns.length);
const maxInputTokens = (MAX_MESSAGES * MAX_MESSAGE_CHARS) / CHARS_PER_TOKEN;
const maxChatTurn = Math.ceil((maxInputTokens * PRICE['gpt-5.5'].input + CHAT_CAP * PRICE['gpt-5.5'].output) / 1_000_000);
const abusive = { chatbot: OLD_CALLS_PER_DAY * 30 * avgChatTurn, maxSize: OLD_CALLS_PER_DAY * 30 * maxChatTurn };

const shortCheckin = sessionCost(d, 'checkin-short');
/** What the cheaper model cost for the same ten sessions, as a share of the main model (measured). */
const economyRatio = sum(runs.economy.sessions, 'cost_micro_usd') / sum(runs.default.sessions, 'cost_micro_usd');
const priceRatio = PRICE['gpt-5.4-mini'].output / PRICE['gpt-5.5'].output;

// What a user costs under the budget: full price up to the switch point, the cheaper model after it, never above the pause point.
const underBudget = (fullCostMicro, plan) => {
  const full = microToEur(fullCostMicro);
  const switchAt = BUDGET[plan] * BUDGET.economyAt[plan];
  const cost = full <= switchAt ? full : switchAt + (full - switchAt) * economyRatio;
  return Math.min(cost, BUDGET[plan] * BUDGET.pauseAt);
};

// ─── The report ──────────────────────────────────────────────────────────

const M = '**measured**';
const A = '**assumed**';
const typical = monthly.typical.default;
const typicalEur = microToEur(typical);

const lines = [];
const out = (...parts) => lines.push(...parts, '');

out('# Cost report: what does a user cost, and when does a subscription stop paying?');
out(`> Generated by \`npm run report:cost\` (scripts/cost-model.mjs) from the replay files in \`docs/cost-report/\`. Don't edit by hand: change the assumptions in the script and run it again.`);
out(`Every number is labelled ${M} (real token counts and costs read from the cost log \`ai_usage\` after live calls) or ${A} (my estimate, or a calculation that depends on one). Costs are in USD because OpenAI bills in USD; euro amounts use ${FX_SOURCE}: 1 EUR = ${USD_PER_EUR.toFixed(4)} USD.`);

out('## The short version');
out([
  `- A short check-in costs **${usd(shortCheckin, 3)}** (${M}); a long one ${usd(sessionCost(d, 'checkin-long'), 3)}, Weekly Insights ${usd(sessionCost(d, 'weekly-insights'), 3)} per run (${M}).`,
  `- A typical user costs about **${usd(typical)} (${eur(typicalEur)}) a month**, a heavy user ${usd(monthly.heavy.default)} (${eur(microToEur(monthly.heavy.default))}) (${A}: measured session costs × assumed usage).`,
  `- Of a €4.99 subscription, ${eur(proceedsEur(4.99))} arrive after VAT and store commission (${A}: 19 % VAT, 15 % commission). The typical user leaves ${eur(proceedsEur(4.99) - typicalEur)}; the heavy user costs more than they pay at €4.99 and is about break-even at €7.99.`,
  `- **${pct(inputCost / textCost)} of the cost is input tokens**, not the answers (${M}). Reasoning tokens are only ${pct(reasoningCost / textCost)}. So low reasoning effort saves just ${pct(1 - total(runs.low) / total(d))} (${M}), while prompt caching (today active for ${pct(cachedShare)} of the input) is the bigger lever.`,
  `- The old limit of ${OLD_CALLS_PER_DAY} calls a day did not limit cost: it allowed ${usd(abusive.chatbot, 0)} a month of ordinary chatting and up to ${usd(abusive.maxSize, 0)} with maximum-size messages (${A}). That is why the limit is now a budget in euros.`,
].join('\n'));

out('## 1. Measured');
out(`**How.** \`scripts/replay-sessions.mjs\` played ten sessions of the demo persona Jonas through the real Edge Functions on the local stack. Jonas's lines are scripted; the AI's replies were real calls to OpenAI. After each session the script read the rows that the functions wrote to \`ai_usage\`. Three runs: the current settings (no reasoning effort sent, so gpt-5.5 uses its default, medium); \`LLM_REASONING_EFFORT=low\`; and every text task on gpt-5.4-mini, the model the budget switches to near a user's limit.`);
out([
  `- Date: ${d.recorded_at.slice(0, 10)}. Models: gpt-5.5 for all text (gpt-5.4-mini in the third run), text-embedding-3-small, gpt-transcribe.`,
  `- Prices (verified in OpenAI's pricing page on 2026-12-14): gpt-5.5 $5.00 input, $0.50 cached input, $30.00 output per 1M tokens; embeddings $0.02 per 1M tokens; transcription $0.0045 per minute.`,
  `- The account had Jonas's demo history (22 check-ins over the last 4 weeks), so the prompts include his memory and matching past entries, like for a real user after a month.`,
  `- ${allCalls(d).length} AI calls per run. Calls that failed or were cut off by the output cap: ${notOk(d)}, ${notOk(runs.low)} and ${notOk(runs.economy)}.`,
  `- Total spent on the three runs: ${usd(d.run_cost_micro_usd, 2)} + ${usd(runs.low.run_cost_micro_usd, 2)} + ${usd(runs.economy.run_cost_micro_usd, 2)}.`,
].join('\n'));

out('### Cost per session');
out(table(
  ['Session', 'What happens', 'Requests', 'Input tokens', 'Output tokens', 'of it reasoning', 'Cost (current)', 'Cost (low effort)', 'Change', 'Cost (gpt-5.4-mini)'],
  names.map((name) => {
    const s = sessionOf(d, name);
    const low = sessionCost(runs.low, name);
    return [
      SESSION_TEXT[name][0], SESSION_TEXT[name][1], s.requests, sum(s.calls, 'input_tokens'), sum(s.calls, 'output_tokens'), sum(s.calls, 'reasoning_tokens'),
      usd(s.cost_micro_usd, 4), usd(low, 4), s.cost_micro_usd > 1000 ? pct(low / s.cost_micro_usd - 1) : '–', usd(sessionCost(runs.economy, name), 4),
    ];
  }).concat([['**All ten**', '', sum(d.sessions, 'requests'), sum(allCalls(d), 'input_tokens'), sum(allCalls(d), 'output_tokens'), sum(allCalls(d), 'reasoning_tokens'), `**${usd(total(d), 4)}**`, `**${usd(total(runs.low), 4)}**`, `**${pct(total(runs.low) / total(d) - 1)}**`, `**${usd(total(runs.economy), 4)}**`]]),
));
out(`All numbers in this table are ${M}; the token columns are from the run with the current settings. One caution: the AI's replies differ between runs, so single sessions vary by chance (Calm Now was even more expensive in the low run, because fewer of its input tokens came from the cache). The totals are the more reliable comparison.`);
out(`**The cheaper model costs ${pct(economyRatio)} of the main one** (${M}). Its prices are ${pct(priceRatio)} of gpt-5.5's ($0.75 input, $4.50 output per 1M tokens); it comes out even lower because it used no reasoning tokens and wrote slightly shorter answers. Every feature worked with it: no call failed or was cut off. Whether its answers are as good was **not** evaluated.`);

out('### Cost per kind of call (current settings)');
out(table(
  ['Call', 'Calls', 'Avg input', 'Avg output', 'Avg reasoning', 'Largest output', 'Avg cost', 'Avg cost (low effort)'],
  [...kinds.entries()].filter(([, k]) => k.cost >= 100).sort((a, b) => b[1].cost / b[1].n - a[1].cost / a[1].n).map(([key, k]) => [
    `\`${key}\``, k.n, Math.round(k.input / k.n), Math.round(k.output / k.n), Math.round(k.reasoning / k.n), k.maxOutput, usd(k.cost / k.n, 4),
    lowKinds.has(key) ? usd(lowKinds.get(key).cost / lowKinds.get(key).n, 4) : '–',
  ]),
));
out(`All ${M}. Embedding calls (${allCalls(d).filter((c) => c.task === 'embed').length} of them) are left out: together they cost ${usd(sum(allCalls(d).filter((c) => c.task === 'embed'), 'cost_micro_usd'), 6)}.`);

out('### Where the money goes');
out(table(
  ['Part of the text-model cost', 'Cost', 'Share'],
  [
    ['Input tokens (prompt, memory, past entries, conversation so far)', usd(inputCost, 4), pct(inputCost / textCost)],
    ['Output: reasoning tokens (never shown)', usd(reasoningCost, 4), pct(reasoningCost / textCost)],
    ['Output: the visible answer', usd(visibleCost, 4), pct(visibleCost / textCost)],
  ],
));
out(`All ${M}. Three things follow:`);
out([
  `1. **Input is the cost driver.** A chat reply is 1–3 sentences (about ${Math.round(sum(chatTurns, 'output_tokens') / chatTurns.length)} output tokens), but each turn sends about ${Math.round(sum(chatTurns, 'input_tokens') / chatTurns.length)} input tokens again: the system prompt, the memory, matching past entries and the whole conversation so far. A conversation of n turns therefore costs roughly n × the prompt.`,
  `2. **Prompt caching barely happens.** Only ${pct(cachedShare)} of the input tokens were billed at the cached price (a tenth), all of them in Calm Now. OpenAI caches a prompt's beginning when at least 1,024 tokens of it are identical to a recent request. The other prompts apparently change too early (for example the memory or the date near the top) or are too short. If the fixed part came first everywhere, most of the input would cost a tenth. **Not done tonight** (it changes prompts, so the evals would have to be re-run); it is the most promising cost lever. ${A} saving if 70 % of chat input were cached: about ${pct(0.7 * 0.9 * (inputCost / textCost))} of the text cost.`,
  `3. **Reasoning effort matters less than expected.** At the default effort gpt-5.5 used almost no reasoning for chat replies (${Math.round(sum(chatTurns, 'reasoning_tokens') / chatTurns.length)} tokens on average) and a moderate amount for the structured tasks. Low effort cut the total by ${pct(1 - total(runs.low) / total(d))}. Whether quality suffers was not measured here; see the progress log, item 10.`,
].join('\n'));

out('## 2. Assumed: what a user costs per month');
out(`There are no real users yet, so the usage is ${A}. Three profiles, in sessions per month:`);
out(table(
  ['Sessions per month', ...Object.keys(PROFILES)],
  names.map((name) => [SESSION_TEXT[name][0], ...Object.keys(PROFILES).map((p) => PROFILES[p][name] ?? 0)]),
));
out(Object.keys(PROFILES).map((p) => `- **${p}**: ${PROFILE_TEXT[p]}`).join('\n'));
out('Cost per user per month = sessions × the measured cost of each session:');
out(table(
  ['Per user and month', ...Object.keys(PROFILES)],
  [
    ['Current settings (gpt-5.5, default effort)', ...Object.keys(PROFILES).map((p) => `**${usd(monthly[p].default)}** (${eur(microToEur(monthly[p].default))})`)],
    ['Low reasoning effort', ...Object.keys(PROFILES).map((p) => `${usd(monthly[p].low)} (${eur(microToEur(monthly[p].low))})`)],
    ['Cheaper model for everything (gpt-5.4-mini)', ...Object.keys(PROFILES).map((p) => `${usd(monthly[p].economy)} (${eur(microToEur(monthly[p].economy))})`)],
  ],
));
out(`All ${A}: the session costs are measured (each row with its own replay run), the session counts are not.`);

out('### The abusive case');
out(`The old limit was ${OLD_CALLS_PER_DAY} AI requests per user and day. Counted in money (${A}, calculated from the limits and prices):`);
out(table(
  ['Someone who uses all 80 requests every day', 'Per request', 'Per month'],
  [
    ['Ordinary chat turns (the measured average turn)', usd(avgChatTurn, 4), `**${usd(abusive.chatbot, 0)}**`],
    [`Maximum-size turns: ${MAX_MESSAGES} messages of ${MAX_MESSAGE_CHARS} characters (about ${maxInputTokens.toLocaleString('en')} input tokens) and a reply up to the cap`, usd(maxChatTurn, 4), `**${usd(abusive.maxSize, 0)}**`],
  ],
));
out(`The same number of calls can cost ${Math.round(abusive.maxSize / abusive.chatbot)}× more or less. A call counter can't tell the difference; a budget in money can.`);

out('## 3. Does the subscription pay?');
out(`What arrives from one month of subscription (${A}: the price includes 19 % German VAT; the store keeps 15 % of the rest, the App Store's Small Business rate; converted for comparison at 1 EUR = ${USD_PER_EUR.toFixed(4)} USD):`);
out(table(
  ['Price per month', 'After VAT', 'After store commission', 'In USD'],
  PRICES_EUR.map((p) => [eur(p), eur(p / (1 + VAT)), `**${eur(proceedsEur(p))}**`, `$${(proceedsEur(p) * USD_PER_EUR).toFixed(2)}`]),
));
out('What is left per user and month after the AI cost (current settings, no budget):');
out(table(
  ['Price', ...Object.keys(PROFILES).map((p) => `${p} (${eur(microToEur(monthly[p].default))})`), 'Break-even AI cost', 'That is …'],
  PRICES_EUR.map((price) => {
    const proceeds = proceedsEur(price);
    const breakEvenMicro = proceeds * USD_PER_EUR * 1_000_000;
    return [
      eur(price),
      ...Object.keys(PROFILES).map((p) => {
        const left = proceeds - microToEur(monthly[p].default);
        return `${left < 0 ? '**' : ''}${left < 0 ? '−' : ''}${eur(Math.abs(left))} (${pct(left / proceeds)})${left < 0 ? '**' : ''}`;
      }),
      eur(proceeds),
      `${Math.floor(breakEvenMicro / shortCheckin)} short check-ins, or ${(breakEvenMicro / typical).toFixed(1)}× the typical user`,
    ];
  }),
));
out(`All ${A}. Reading the table:`);
const heavyEur = microToEur(monthly.heavy.default);
out([
  `- **Unprofitable means: AI cost above the "break-even" column.** At €4.99 that is more than ${Math.floor((proceedsEur(4.99) * USD_PER_EUR * 1_000_000) / shortCheckin)} short check-ins a month (about ${(Math.floor((proceedsEur(4.99) * USD_PER_EUR * 1_000_000) / shortCheckin) / 30).toFixed(1)} a day), or ${((proceedsEur(4.99) * USD_PER_EUR * 1_000_000) / typical).toFixed(1)}× the typical usage.`,
  `- The **heavy** profile (${eur(heavyEur)}) loses money at €4.99, is ${proceedsEur(7.99) >= heavyEur ? 'just covered' : 'just short'} at €7.99 and leaves ${pct((proceedsEur(9.99) - heavyEur) / proceedsEur(9.99))} at €9.99.`,
  `- The **typical** profile keeps ${pct((proceedsEur(4.99) - typicalEur) / proceedsEur(4.99))} at €4.99, ${pct((proceedsEur(7.99) - typicalEur) / proceedsEur(7.99))} at €7.99 and ${pct((proceedsEur(9.99) - typicalEur) / proceedsEur(9.99))} at €9.99.`,
  `- At the standard 30 % commission instead of 15 %, every "arrives" number is ${pct(1 - 0.7 / 0.85)} lower: €4.99 would bring ${eur((4.99 / (1 + VAT)) * 0.7)}.`,
  '- Not included: free users (they cost and pay nothing), Supabase, Langfuse, RevenueCat, the Apple developer fee, refunds, and any income tax.',
].join('\n'));

out('## 4. What the budget does with these numbers');
out(`The budget (decision 28) uses these numbers as its defaults; they are rows in the table \`billing_plans\` and can be changed with one SQL statement.`);
out(table(
  ['Plan', 'Budget per month', 'Cheaper model from', 'Paused at', 'Why'],
  [
    ['free', eur(BUDGET.free), eur(BUDGET.free * BUDGET.economyAt.free), eur(BUDGET.free * BUDGET.pauseAt), `About ${Math.floor((BUDGET.free * BUDGET.economyAt.free * USD_PER_EUR * 1_000_000) / shortCheckin)} check-ins at full quality to try the app, then the cheaper model. A free user who checks in every day costs about ${eur(underBudget(30 * shortCheckin, 'free'))} a month.`],
    ['subscriber', eur(BUDGET.subscriber), eur(BUDGET.subscriber * BUDGET.economyAt.subscriber), eur(BUDGET.subscriber * BUDGET.pauseAt), `The typical user (${eur(typicalEur)}) never notices it. The pause point is about what a €7.99 subscription brings in (${eur(proceedsEur(7.99))}).`],
  ],
));
out(`With the budget, the heavy subscriber no longer costs ${eur(heavyEur)} but about **${eur(underBudget(monthly.heavy.default, 'subscriber'))}** a month: full quality up to ${eur(BUDGET.subscriber * BUDGET.economyAt.subscriber)}, the cheaper model (${pct(economyRatio)} of the cost) for the rest. Nobody in the three profiles gets paused; reaching the pause point takes about ${Math.round((BUDGET.subscriber * BUDGET.economyAt.subscriber + (BUDGET.subscriber * (BUDGET.pauseAt - BUDGET.economyAt.subscriber)) / economyRatio) / typicalEur)}× the typical usage. The most a subscriber can ever cost is ${eur(BUDGET.subscriber * BUDGET.pauseAt)} a month, instead of ${usd(abusive.maxSize, 0)}. All ${A}.`);
out(`The global limit for all users together is ${eur(BUDGET.globalPerDay, 0)} a day (${A}; the old limit of 4,000 calls a day was worth about ${usd(4000 * Math.round(total(d) / sum(d.sessions, 'requests')), 0)} at the measured average of ${usd(total(d) / sum(d.sessions, 'requests'), 4)} per request).`);

out('## 5. Limits of this report');
out([
  '- **Small sample.** Ten sessions, each played once per setting. Model output varies from run to run; expect ±20 % on a single session.',
  '- **One persona, in English.** A user who writes much longer messages, or in German (more tokens per word), costs more per turn.',
  '- **The history grows.** Measured with four weeks of history. The prompts cap how much history they include (Weekly Insights reads at most 40 entries), so the cost per session should level off, but that was not measured for a user with a year of entries.',
  '- **Usage is assumed.** The three profiles are my estimate. After launch, `npm run stats` (owner statistics) shows the real distribution; the profile numbers in `scripts/cost-model.mjs` should then be replaced.',
  '- **Voice input** was measured with two short computer-generated recordings; real voice messages are longer. At $0.0045 a minute it stays small: 100 minutes a month cost $0.45.',
  '- **The exchange rate moves.** Costs are in USD, income in EUR. A 10 % weaker euro makes every AI cost 10 % more expensive in euro terms.',
].join('\n'));

writeFileSync('docs/cost-report.md', `${lines.join('\n').trimEnd()}\n`);
console.log('docs/cost-report.md written.');
console.log(`typical ${usd(typical)} | heavy ${usd(monthly.heavy.default)} | light ${usd(monthly.light.default)} | short check-in ${usd(shortCheckin, 4)} | input share ${pct(inputCost / textCost)} | low effort ${pct(total(runs.low) / total(d) - 1)}`);
