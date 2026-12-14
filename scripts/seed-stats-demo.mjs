/**
 * Simulated usage for the owner statistics: fills the LOCAL cost log with a
 * believable month so that `npm run stats` has something to show before
 * there are real users. Nothing here is measured usage. The per-call token
 * numbers are close to the live replay (docs/cost-report.md); how often
 * people use the app is the same assumption as the report's three profiles.
 *
 * What it writes, from the 1st of this month to yesterday:
 *   - 150 users: 60 % light, 30 % typical, 10 % heavy
 *   - their AI calls, through record_ai_usage() like real calls (so the
 *     budget counters move too), switching to the cheaper model once a user
 *     passes the economy point of their plan, as the budget would
 *   - subscriptions for a share of them: a purchase event in the RevenueCat
 *     inbox and an entitlement
 *   - one day with three times the usual activity (to have an anomaly to find)
 *
 * Every simulated call has a request id starting with "sim-"; the report
 * says so when it finds them. The cost log is append-only, so the rows can't
 * be removed one by one: `npx supabase db reset` empties the local database.
 *
 * Run: npm run seed:stats-demo   (local stack only; refuses anything else)
 */
import { execFileSync } from 'node:child_process';
import { asServer, createUser, rpc } from './lib/local.mjs';

// ─── A repeatable random source ──────────────────────────────────────────
let seed = 42;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const chance = (p) => random() < p;
const around = (n, spread = 0.25) => Math.max(1, Math.round(n * (1 - spread + 2 * spread * random())));

// ─── The period ──────────────────────────────────────────────────────────
const now = new Date();
const first = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
const days = Math.max(1, Math.floor((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - first) / 86_400_000)); // up to yesterday
const busyDay = Math.max(0, days - 4); // the day with three times the activity
const at = (day) => new Date(first + day * 86_400_000 + Math.floor(random() * 86_000_000)).toISOString();

// ─── Profiles (how often) and sessions (which calls) ─────────────────────
const PROFILES = {
  light: { share: 0.6, checkin: 0.25, long: 0.1, calm: 0.03, solve: 0.01, voice: 0.05, subscribes: 0.05 },
  typical: { share: 0.3, checkin: 0.7, long: 0.3, calm: 0.1, solve: 0.05, voice: 0.2, subscribes: 0.3 },
  heavy: { share: 0.1, checkin: 0.97, long: 0.7, calm: 0.35, solve: 0.25, voice: 0.6, subscribes: 0.6 },
};
const MAIN = 'gpt-5.5';
const ECONOMY = 'gpt-5.4-mini';
// Micro-USD per token: input, cached input, output (model_prices, valid from 2026-12-01).
const PRICE = { [MAIN]: [5, 0.5, 30], [ECONOMY]: [0.75, 0.075, 4.5] };
// Where the budget moves a user to the cheaper model (billing_plans: budget × economy_at_pct).
const ECONOMY_AT = { free: 541_000, subscriber: 2_596_800 };

const calls = [];
function call(user, when, feature, task, { input = 0, cached = 0, output = 0, audioMs = 0, model } = {}) {
  const textModel = user.cost >= ECONOMY_AT[user.plan] ? ECONOMY : MAIN;
  const used = model ?? textModel;
  const [pi, pc, po] = PRICE[used] ?? [0, 0, 0];
  user.cost += Math.ceil((input - cached) * pi + cached * pc + output * po);
  calls.push({ user: user.id, when, feature, task, model: used, input, cached, output, audioMs });
}
function checkin(user, day, long) {
  const when = at(day);
  const turns = long ? around(8, 0.2) : around(3, 0.3);
  if (chance(user.profile.voice)) call(user, when, 'transcribe', 'transcribe', { audioMs: around(20_000, 0.5), model: 'gpt-transcribe' });
  for (let turn = 0; turn < turns; turn++) {
    call(user, when, 'checkin-chat', 'embed', { input: around(40), model: 'text-embedding-3-small' });
    call(user, when, 'checkin-chat', 'chat:checkin', { input: around(2_200 + turn * 300), output: around(200) });
  }
  call(user, when, 'checkin-complete', 'json:checkin', { input: around(long ? 6_000 : 3_800), output: around(long ? 1_500 : 1_200) });
}
function calmNow(user, day) {
  const when = at(day);
  for (let turn = 0; turn < around(4); turn++) call(user, when, 'calm-now', 'chat:calm', { input: around(1_800), cached: 1_100, output: around(120) });
}
function stressSolving(user, day) {
  const when = at(day);
  for (let turn = 0; turn < around(5); turn++) call(user, when, 'stress-solving', 'chat:solve', { input: around(2_600), output: around(260) });
  call(user, when, 'untangle-plan', 'json:untangle_plan', { input: around(4_200), output: around(650) });
}

// ─── Users ───────────────────────────────────────────────────────────────
const TOTAL = 150;
console.log(`Simulating ${TOTAL} users over ${days} day(s), from ${new Date(first).toISOString().slice(0, 10)}…`);
const users = [];
for (let i = 0; i < TOTAL; i += 10) {
  const batch = await Promise.all(Array.from({ length: Math.min(10, TOTAL - i) }, () => createUser()));
  for (const { id } of batch) {
    const r = random();
    const name = r < PROFILES.light.share ? 'light' : r < PROFILES.light.share + PROFILES.typical.share ? 'typical' : 'heavy';
    const profile = PROFILES[name];
    const subscribesOn = chance(profile.subscribes) ? Math.floor(random() * Math.min(days, 5)) : null;
    users.push({ id, name, profile, cost: 0, plan: 'free', subscribesOn, joined: chance(0.7) ? 0 : Math.floor(random() * days) });
  }
}

// ─── The month, day by day ───────────────────────────────────────────────
for (let day = 0; day < days; day++) {
  const boost = day === busyDay ? 3 : 1;
  for (const user of users) {
    if (day < user.joined) continue;
    if (user.subscribesOn === day) user.plan = 'subscriber';
    const p = user.profile;
    for (let round = 0; round < boost; round++) {
      if (chance(p.checkin)) checkin(user, day, chance(p.long));
      if (chance(p.calm)) calmNow(user, day);
      if (chance(p.solve)) stressSolving(user, day);
    }
    // Weekly Insights: once a week for users who check in regularly.
    if (p.checkin >= 0.5 && day % 7 === 6) call(user, at(day), 'deep-dive-generate', 'json:deep_dives', { input: around(9_500), output: around(1_400) });
  }
}

// ─── Writing ─────────────────────────────────────────────────────────────
const run = Date.now().toString(36);
const quote = (text) => `'${String(text).replace(/'/g, "''")}'`;
const BATCH = 2_000;
for (let i = 0; i < calls.length; i += BATCH) {
  const values = calls
    .slice(i, i + BATCH)
    .map((c, j) => `(${quote(`sim-${run}-${i + j}`)}, ${quote(c.user)}::uuid, ${quote(c.feature)}, ${quote(c.task)}, ${quote(c.model)}, ${c.input}, ${c.cached}, ${c.output}, ${c.audioMs}, ${quote(c.when)}::timestamptz)`)
    .join(',\n');
  const sql = `select count(*) from (
    select public.record_ai_usage(p_request_id => v.id, p_user_id => v.user_id, p_feature => v.feature, p_task => v.task, p_model => v.model,
             p_input_tokens => v.input, p_cached_input_tokens => v.cached, p_output_tokens => v.output, p_audio_ms => v.audio_ms, p_at => v.at)
      from (values ${values}) as v (id, user_id, feature, task, model, input, cached, output, audio_ms, at)
  ) x;`;
  execFileSync('docker', ['exec', '-i', 'supabase_db_destress-ai', 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1'], { input: sql, stdio: ['pipe', 'ignore', 'inherit'] });
  process.stdout.write(`\r  ${Math.min(i + BATCH, calls.length).toLocaleString('en-US')} of ${calls.length.toLocaleString('en-US')} calls written`);
}
console.log();

// Subscriptions: a purchase in the RevenueCat inbox (€7.99 = $8.64, 15.97 % tax, 15 % commission) and the entitlement.
const subscribers = users.filter((u) => u.subscribesOn !== null);
const events = subscribers.map((u) => {
  const when = first + u.subscribesOn * 86_400_000 + 3_600_000;
  const id = `SIM-${run}-${u.id.slice(0, 8)}`.toUpperCase();
  return {
    event_id: id,
    type: 'INITIAL_PURCHASE',
    app_user_id: u.id,
    environment: 'PRODUCTION',
    event_at: new Date(when).toISOString(),
    status: 'processed',
    note: 'simulated (scripts/seed-stats-demo.mjs)',
    payload: { id, type: 'INITIAL_PURCHASE', app_user_id: u.id, product_id: 'destress_monthly', store: 'APP_STORE', environment: 'PRODUCTION', currency: 'EUR', price: 8.64, price_in_purchased_currency: 7.99, tax_percentage: 0.1597, commission_percentage: 0.15, event_timestamp_ms: when },
  };
});
if (events.length) {
  const inserted = await asServer('POST', 'revenuecat_events', events);
  if (inserted.status >= 300) throw new Error(`could not insert the purchase events: ${JSON.stringify(inserted.data)}`);
  for (const u of subscribers) {
    const purchased = first + u.subscribesOn * 86_400_000 + 3_600_000;
    await rpc('apply_entitlement', { p_user_id: u.id, p_synced_at: new Date().toISOString(), p_has_entitlement: true, p_entitlement_id: 'pro', p_product_id: 'destress_monthly', p_store: 'app_store', p_period_type: 'normal', p_purchased_at: new Date(purchased).toISOString(), p_expires_at: new Date(purchased + 30 * 86_400_000).toISOString() });
  }
}

const count = (name) => users.filter((u) => u.name === name).length;
console.log(`Done: ${count('light')} light, ${count('typical')} typical, ${count('heavy')} heavy users; ${subscribers.length} subscribers; busiest day ${new Date(first + busyDay * 86_400_000).toISOString().slice(0, 10)}.`);
console.log('Now run: npm run stats');
