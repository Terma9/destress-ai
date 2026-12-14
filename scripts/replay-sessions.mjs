/**
 * Replays a handful of realistic sessions of the demo persona Jonas through
 * the real Edge Functions on the local stack, with LIVE model calls, and
 * reads what each one cost from the cost log (ai_usage).
 *
 * What is played: the user's lines are scripted (Jonas, from the demo
 * fixture or written in his voice); the AI's replies are real. So the token
 * counts, including the hidden reasoning tokens, are measured, not guessed.
 *
 * Sessions:
 *   checkin-short     the AI opens, 3 answers, finish            (most days)
 *   checkin-resume    reopen the same day, 2 more answers, finish again
 *   checkin-long      8 answers about several topics, finish      (a chatty day)
 *   calm-now          6 messages in an acute moment
 *   stress-solving    problem, 4 answers, "Make my plan"
 *   plan-update       an update on that plan, a new plan version
 *   weekly-insights   Weekly Insights over four weeks of entries
 *   search            two searches by meaning
 *   community         preview a post, publish it, one comment
 *   voice             two voice messages (needs --audio=a.wav,b.wav)
 *
 * The result (usage and cost per call, no conversation text) is written to
 * docs/cost-report/replay-<label>.json; scripts/cost-model.mjs turns the
 * files into the tables of docs/cost-report.md.
 *
 * This spends real money (about $0.50–1.00 per run with gpt-5.5). It stops
 * before starting if the cost log already shows more than --cap (USD) of
 * live spending.
 *
 * Run: npm run functions:live   (in its own terminal; needs supabase/functions/.env.local)
 *      node --env-file=.env.stack.local scripts/replay-sessions.mjs --label=default --cap=2.5
 *      add LLM_REASONING_EFFORT=low to the functions' env and run again with --label=low
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { asServer, asUser, fn, signUp, URL } from './lib/local.mjs';
import * as jonas from '../supabase/functions/_shared/fixtures/demo-jonas.ts';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const label = args.label ?? 'default';
const cap = Number(args.cap ?? 2.5);
const only = args.only ? args.only.split(',') : null;
const audioFiles = args.audio ? args.audio.split(',') : [];
const day = new Date().toISOString().slice(0, 10);

const usd = (micro) => `$${(micro / 1_000_000).toFixed(4)}`;
const userLines = (messages) => messages.filter((m) => m.role === 'user').map((m) => m.content);

/** Live spending so far, from the cost log: everything that didn't go to the mock or come from a test. */
async function liveSpend() {
  const { data } = await asServer('GET', "ai_usage?select=cost_micro_usd,provider_request_id&feature=neq.test&limit=100000");
  return (data ?? []).filter((r) => !String(r.provider_request_id ?? '').includes('mock')).reduce((sum, r) => sum + (r.cost_micro_usd ?? 0), 0);
}

const spentBefore = await liveSpend();
if (spentBefore / 1_000_000 >= cap) {
  console.error(`Live spending so far is ${usd(spentBefore)}, at or above the cap of $${cap}. Not starting.`);
  process.exit(1);
}
console.log(`Replay "${label}" against ${URL}. Live spending so far: ${usd(spentBefore)} (cap $${cap}).`);

// ─── Calling the functions ───────────────────────────────────────────────

const steps = [];
async function call(user, name, body, options) {
  const started = Date.now();
  const res = await fn(user.token, name, body && { day, language: 'en', ...body }, options);
  steps.push({ function: name, status: res.status, ms: Date.now() - started });
  if (res.status >= 400) throw new Error(`${name} answered HTTP ${res.status}: ${res.text.slice(0, 300)}`);
  return res;
}

/** A conversation like the app runs it: every user line gets a real AI reply. */
async function converse(user, name, lines, extra = {}, { opens = false, history = [] } = {}) {
  const messages = [...history];
  if (opens) messages.push({ role: 'assistant', content: (await call(user, name, { messages, ...extra })).text });
  for (const line of lines) {
    messages.push({ role: 'user', content: line });
    messages.push({ role: 'assistant', content: (await call(user, name, { messages, ...extra })).text });
  }
  return messages;
}

async function newJonas() {
  const user = await signUp();
  const seeded = await fn(user.token, 'seed-demo', { day });
  if (seeded.status !== 200) throw new Error(`seed-demo answered HTTP ${seeded.status}: ${seeded.text}`);
  return user;
}

// ─── Reading the cost of a session from the log ──────────────────────────

const COLUMNS = 'id,feature,task,model,input_tokens,cached_input_tokens,output_tokens,reasoning_tokens,audio_ms,cost_micro_usd,status,duration_ms,trace_id';

/** Rows are written in the background: wait until no new one has arrived for a moment. */
async function rowsSince(user, lastId) {
  let rows = [];
  let stableSince = Date.now();
  for (;;) {
    const { data } = await asServer('GET', `ai_usage?user_id=eq.${user.id}&id=gt.${lastId}&order=id.asc&select=${COLUMNS}`);
    if ((data ?? []).length !== rows.length) stableSince = Date.now();
    rows = data ?? [];
    if (Date.now() - stableSince > 2500) return rows;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

const sessions = [];
const lastIds = new Map();

async function session(name, user, play) {
  if (only && !only.includes(name)) return;
  process.stdout.write(`  ${name} … `);
  steps.length = 0;
  // Whatever was logged before (the demo seed's embeddings) doesn't belong to this session.
  if (!lastIds.has(user.id)) lastIds.set(user.id, (await rowsSince(user, 0)).at(-1)?.id ?? 0);
  try {
    await play();
  } catch (err) {
    console.log(`FAILED: ${err.message}`);
    sessions.push({ session: name, failed: err.message, steps: [...steps], calls: [] });
    return;
  }
  const rows = await rowsSince(user, lastIds.get(user.id));
  if (rows.length) lastIds.set(user.id, rows.at(-1).id);
  const cost = rows.reduce((sum, r) => sum + (r.cost_micro_usd ?? 0), 0);
  sessions.push({ session: name, requests: steps.length, cost_micro_usd: cost, steps: [...steps], calls: rows.map(({ id: _id, ...r }) => r) });
  const reasoning = rows.reduce((sum, r) => sum + r.reasoning_tokens, 0);
  const output = rows.reduce((sum, r) => sum + r.output_tokens, 0);
  console.log(`${steps.length} requests, ${rows.length} AI calls, ${usd(cost)} (reasoning ${reasoning} of ${output} output tokens)`);
}

// ─── The sessions ────────────────────────────────────────────────────────

const a = await newJonas();
let today = [];

await session('checkin-short', a, async () => {
  today = await converse(a, 'checkin-chat', [
    'Pretty good. Markus asked for something at 5 again and I said I can do it tomorrow morning.',
    'He just said fine. I was home by 6:30 and went for a walk.',
    'About 7 and a half hours. I feel rested.',
  ], {}, { opens: true });
  await call(a, 'checkin-complete', { messages: today });
});

await session('checkin-resume', a, async () => {
  const resumed = [...today, { role: 'assistant', content: (await call(a, 'checkin-chat', { messages: today, resume: true })).text }];
  const more = await converse(a, 'checkin-chat', [
    'One more thing: my sister called, she is moving next month and wants my help. I said yes, but it is on a work day.',
    'I will ask for the day off tomorrow. That feels fine.',
  ], {}, { history: resumed });
  await call(a, 'checkin-complete', { messages: more });
});

await session('calm-now', a, async () => {
  await converse(a, 'untangle-chat', userLines(jonas.calmSession.messages), { intensity: jonas.calmSession.before, mode: 'calm', breathed: true });
});

let planMessages = [];
let planId = null;
await session('stress-solving', a, async () => {
  // The first five user lines of the fixture are the conversation up to "Make my plan".
  planMessages = await converse(a, 'untangle-chat', userLines(jonas.bossPlan.messages).slice(0, 5), { intensity: jonas.bossPlan.before, mode: 'plan' });
  planId = (await call(a, 'untangle-plan', { messages: planMessages, intensity: jonas.bossPlan.before })).json.id;
});

await session('plan-update', a, async () => {
  const updated = await converse(a, 'untangle-chat', [userLines(jonas.bossPlan.messages)[5]], { intensity: 5, mode: 'plan', sessionId: planId }, { history: planMessages });
  await call(a, 'untangle-plan', { messages: updated, intensity: 5, sessionId: planId });
});

await session('weekly-insights', a, async () => {
  // The demo seeds last Sunday's insights. Locally, move them back 8 days so new ones are due.
  const { data: analyses } = await asServer('GET', `analyses?user_id=eq.${a.id}&select=id,created_at&order=created_at.desc&limit=1`);
  if (analyses?.[0]) {
    await asServer('PATCH', `analyses?id=eq.${analyses[0].id}`, { created_at: new Date(Date.parse(analyses[0].created_at) - 8 * 86_400_000).toISOString() });
  }
  await call(a, 'deep-dive-generate', {});
});

await session('search', a, async () => {
  await call(a, 'search-checkins', { query: 'when did I sleep badly after working late?' });
  await call(a, 'search-checkins', { query: 'what helps me calm down' });
});

await session('community', a, async () => {
  const { data: published } = await asUser(a.token, 'POST', 'rpc/community_feed', { p_theme: null, p_for_me: false, p_limit: 5 });
  const created = await asUser(a.token, 'POST', 'success_stories', {
    session_id: planId, theme: 'work', title: jonas.bossPlan.title, situation: jonas.bossPlan.problem,
    solution: jonas.bossPlan.plan.steps.map((s) => s.text).join(' '), intensity_before: 8, intensity_after: 3,
  }, 'return=representation');
  const storyId = created.data?.[0]?.id;
  if (!storyId) throw new Error(`creating a story failed: ${JSON.stringify(created.data)}`);
  const { review } = (await call(a, 'community-publish', { storyId, action: 'preview' })).json;
  await call(a, 'community-publish', { storyId, action: 'publish', title: review.title, body: review.body });
  const target = (published ?? [])[0]?.id ?? storyId;
  await call(a, 'community-comment', { storyId: target, text: 'Thank you for sharing this. The sentence for the boss is what I needed.' });
});

await session('voice', a, async () => {
  if (!audioFiles.length) throw new Error('no --audio files given');
  for (const file of audioFiles) {
    await call(a, 'transcribe', null, { raw: readFileSync(file), contentType: 'audio/wav', query: '?language=en' });
  }
});

const b = only && !only.includes('checkin-long') ? null : await newJonas();
if (b) {
  await session('checkin-long', b, async () => {
    const long = await converse(b, 'checkin-chat', [
      'Mixed. The morning was fine, then at 5:20 Markus came with a client deck that "has to go out tonight".',
      'I said I can do it tomorrow morning. He pushed a bit and said the client is waiting. So I stayed until 8.',
      'Angry at myself. I had the sentence ready and still gave in when he pushed.',
      'Probably that the client really was waiting this time. But I never asked what I could drop for it.',
      'Also my sister is moving next month and I promised to help. It is on a Thursday, so I need a day off.',
      'Not yet. I keep putting it off because the team is short right now.',
      'Six hours maybe. I was on my phone until midnight, reading work mails.',
      'Football is tomorrow evening. That usually fixes my sleep. And I will ask for the day off before lunch.',
    ], {}, { opens: true });
    await call(b, 'checkin-complete', { messages: long });
  });
}

// ─── Save ────────────────────────────────────────────────────────────────

const spentAfter = await liveSpend();
const file = `docs/cost-report/replay-${label}.json`;
// With --only, merge into an existing file of the same label instead of dropping its other sessions.
let previous = [];
if (only) {
  try {
    previous = JSON.parse(readFileSync(file, 'utf8')).sessions.filter((s) => !sessions.some((n) => n.session === s.session));
  } catch { /* no earlier run */ }
}
mkdirSync('docs/cost-report', { recursive: true });
writeFileSync(file, `${JSON.stringify({
  label,
  recorded_at: new Date().toISOString(),
  note: 'Measured: usage and cost per AI call of replayed demo sessions, read from ai_usage. Costs in micro-USD. No conversation content.',
  run_cost_micro_usd: spentAfter - spentBefore,
  sessions: [...previous, ...sessions],
}, null, 2)}\n`);

console.log(`\nThis run: ${usd(spentAfter - spentBefore)}. Live spending in total: ${usd(spentAfter)}. Saved ${file}`);
process.exit(sessions.some((s) => s.failed) ? 1 : 0);
