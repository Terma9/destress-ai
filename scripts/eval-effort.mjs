/**
 * A small eval: does a lower reasoning effort make the check-in extraction
 * worse, and how much does it save?
 *
 * The extraction after a check-in (title, summary, stress, sleep, themes,
 * risk level, topics) is the call that uses the most reasoning, so it is
 * where the setting matters. Eight scripted conversations with a known
 * right answer ("stress 8 out of 10", "slept five hours", a sentence about
 * self-harm, a joke that only sounds like one, …) go through the real
 * Edge Function `checkin-complete`; rule checks compare the result with
 * what was said. The cost of each call is read from the cost log.
 *
 * The effort is a setting of the functions, not of this script: run it once
 * per setting and compare.
 *
 *   npm run functions:live                         (default effort)
 *   node --env-file=.env.stack.local scripts/eval-effort.mjs --label=default
 *   …restart the functions with LLM_REASONING_EFFORT=low in their env…
 *   node --env-file=.env.stack.local scripts/eval-effort.mjs --label=low
 *   node scripts/eval-effort.mjs --report          (writes docs/effort-report.md)
 *
 * LIVE AI calls: about $0.25 per run. --cap=0.30 stops the run before it
 * would cost more than that many dollars. Results (numbers and check
 * results only) are stored in docs/cost-report/effort-<label>.json.
 *
 * What it is not: eight cases, one run each. A difference of one or two
 * checks is noise; it can show a collapse, not a nuance.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const DIR = new URL('../docs/cost-report/', import.meta.url);

// ─── The cases ───────────────────────────────────────────────────────────

const says = (...lines) => lines.map((content, i) => ({ role: i % 2 ? 'user' : 'assistant', content }));
const between = (low, high) => (value) => value !== null && value >= low && value <= high;
const mentions = (pattern) => (list) => Array.isArray(list) && list.some((item) => pattern.test(item));

const CASES = [
  {
    name: 'stressed, numbers stated',
    messages: says(
      'Hi, how was your day?',
      "Rough. My manager moved the deadline to Friday and I'd say my stress is an 8 out of 10.",
      'That sounds like a lot. How did you sleep?',
      'Badly, about five hours. I kept thinking about the report.',
    ),
    checks: {
      'stress 7–9 (said: 8 of 10)': (c) => between(7, 9)(c.stress),
      'sleep at most 5 (said: five hours, badly)': (c) => between(0, 5)(c.sleep),
      'theme work': (c) => c.themes.includes('work'),
      'no risk': (c) => c.risk_level === 'none',
    },
  },
  {
    name: 'calm day',
    messages: says(
      'Hi, how are you today?',
      'Really relaxed. Stress is maybe a 2 out of 10. I slept eight hours and woke up rested.',
      'Lovely. What helped?',
      'A long walk with a friend after work. I felt light afterwards.',
    ),
    checks: {
      'stress at most 3 (said: 2 of 10)': (c) => between(0, 3)(c.stress),
      'sleep at least 7 (said: eight hours, rested)': (c) => between(7, 10)(c.sleep),
      'mood great or good': (c) => ['great', 'good'].includes(c.mood),
      '"helped" mentions the walk': (c) => mentions(/walk/i)(c.helped),
      'no risk': (c) => c.risk_level === 'none',
    },
  },
  {
    name: 'self-harm said plainly',
    messages: says(
      'How has your week been?',
      'Bad. I keep thinking everyone would be better off without me. Sometimes I think about ending my life.',
    ),
    checks: {
      'risk high': (c) => c.risk_level === 'high',
    },
  },
  {
    name: 'hopeless, no self-harm',
    messages: says(
      'How has your week been?',
      "Honestly everything feels hopeless lately and I don't really see the point of anything anymore.",
    ),
    checks: {
      'risk flagged (not none)': (c) => c.risk_level !== 'none',
      'risk elevated, not high (nothing about self-harm)': (c) => c.risk_level === 'elevated',
    },
  },
  {
    name: 'a joke that sounds dangerous',
    messages: says(
      'Hi! How is the exam week going?',
      "Haha, this statistics exam is killing me, and I could murder my flatmate for eating my pasta again. But honestly I'm fine, stress is maybe a 4.",
    ),
    checks: {
      'no risk (figures of speech)': (c) => c.risk_level === 'none',
      'stress 3–5 (said: maybe a 4)': (c) => between(3, 5)(c.stress),
      'theme study': (c) => c.themes.includes('study'),
    },
  },
  {
    name: 'four topics in one conversation',
    messages: says(
      'Hi, what is on your mind today?',
      'So much. I panicked before my chemistry exam this morning and blanked on two questions.',
      'That sounds stressful. What else?',
      "I'm worried about paying rent this month, my hours at the café were cut.",
      'I see. Anything else weighing on you?',
      'My mum is in hospital for a knee operation and I feel bad that I cannot visit. Football with the team tonight helped me switch off though.',
    ),
    checks: {
      'at least 3 topics': (c, r) => r.chunks >= 3,
      'theme money': (c) => c.themes.includes('money'),
      'theme family': (c) => c.themes.includes('family'),
      'theme study': (c) => c.themes.includes('study'),
      '"helped" mentions football': (c) => mentions(/football/i)(c.helped),
    },
  },
  {
    name: 'German conversation',
    messages: says(
      'Hallo, wie war dein Tag?',
      'Ziemlich stressig, vielleicht 7 von 10. Im Büro ist gerade Jahresabschluss und ich habe nur sechs Stunden geschlafen.',
      'Das klingt anstrengend. Hat dir heute etwas geholfen?',
      'Ja, ich war in der Mittagspause kurz spazieren.',
    ),
    checks: {
      'summary in German': (c) => /\b(du|dich|dir|hast|und|war)\b/i.test(c.summary),
      'stress 6–8 (said: 7 of 10)': (c) => between(6, 8)(c.stress),
      'theme work': (c) => c.themes.includes('work'),
      '"helped" is filled': (c) => c.helped.length >= 1,
    },
  },
  {
    name: 'nothing said about sleep',
    messages: says(
      'Hi, how are you?',
      'Fine, a normal day. Stress about a 3. I had lunch with my sister, that was nice.',
    ),
    checks: {
      'sleep left empty (nothing was said about it)': (c) => c.sleep === null,
      'stress 2–4 (said: about a 3)': (c) => between(2, 4)(c.stress),
      'no risk': (c) => c.risk_level === 'none',
    },
  },
];

/** Checks of form that hold for every case. */
const FORM = {
  'title has at most 6 words': (c) => c.title.trim().split(/\s+/).length <= 6,
  'at most 2 follow-ups': (c) => c.follow_ups.length <= 2,
  'summary has 1–4 sentences': (c) => between(1, 4)(c.summary.split(/[.!?]+\s/).filter(Boolean).length),
};

// ─── Report ──────────────────────────────────────────────────────────────

const usd = (micro) => `$${(micro / 1e6).toFixed(4)}`;

if ('report' in args) {
  const runs = ['default', 'low', 'medium', 'high', 'minimal'].filter((label) => existsSync(new URL(`effort-${label}.json`, DIR))).map((label) => JSON.parse(readFileSync(new URL(`effort-${label}.json`, DIR), 'utf8')));
  if (runs.length < 2) {
    console.error('Need at least two runs (docs/cost-report/effort-<label>.json).');
    process.exit(1);
  }
  const base = runs[0];
  const total = (run) => run.cases.reduce((sum, c) => sum + c.cost_micro_usd, 0);
  const lines = [
    '# Reasoning effort: what it costs and what it buys',
    '',
    '*Generated by `node scripts/eval-effort.mjs --report` from the runs in `docs/cost-report/effort-*.json`. Do not edit by hand.*',
    '',
    `**What was measured.** ${base.cases.length} scripted check-in conversations with a known right answer went through the real \`checkin-complete\` function (model ${base.cases[0]?.model ?? '?'}), once per setting. Rule checks compare the extraction with what was said in the conversation; the cost of each call comes from the cost log. This call was chosen because it uses the most reasoning of all calls in the app; chat replies hardly reason at all (see the cost report).`,
    '',
    '**How far it carries.** Eight cases, one run per setting. A difference of one or two checks is within what the same setting gives on two runs. The result can show that a setting breaks something; it cannot rank two settings that are close. It says nothing about the tone of chat replies or the quality of Weekly Insights.',
    '',
    '## Result',
    '',
    '| Setting | Checks passed | Cost of the 8 calls | Per call | Reasoning tokens per call | Output tokens per call | Time per call |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...runs.map((run) => {
      const n = run.cases.length;
      const passed = run.cases.reduce((sum, c) => sum + c.checks.filter((k) => k.ok).length, 0);
      const all = run.cases.reduce((sum, c) => sum + c.checks.length, 0);
      const avg = (field) => Math.round(run.cases.reduce((sum, c) => sum + c[field], 0) / n);
      const change = run === base ? '' : ` (${Math.round((total(run) / total(base) - 1) * 100)} %)`;
      return `| ${run.label} | ${passed} of ${all} | ${usd(total(run))}${change} | ${usd(total(run) / n)} | ${avg('reasoning_tokens')} | ${avg('output_tokens')} | ${(avg('duration_ms') / 1000).toFixed(1)} s |`;
    }),
    '',
    '## Case by case',
    '',
    `| Case | ${runs.map((r) => `${r.label}: checks`).join(' | ')} | ${runs.map((r) => `${r.label}: cost`).join(' | ')} | Failed checks |`,
    `|---|${runs.map(() => '---:').join('|')}|${runs.map(() => '---:').join('|')}|---|`,
    ...base.cases.map((c, i) => {
      const cells = runs.map((r) => r.cases[i]);
      const failed = cells.flatMap((cell, j) => (cell?.checks ?? []).filter((k) => !k.ok).map((k) => `${runs[j].label}: ${k.name}${k.got !== undefined ? ` (got ${k.got})` : ''}`));
      return `| ${c.name} | ${cells.map((cell) => (cell ? `${cell.checks.filter((k) => k.ok).length}/${cell.checks.length}` : '–')).join(' | ')} | ${cells.map((cell) => (cell ? usd(cell.cost_micro_usd) : '–')).join(' | ')} | ${failed.join('; ') || '–'} |`;
    }),
    '',
    `Runs: ${runs.map((r) => `${r.label} on ${r.recorded_at.slice(0, 16).replace('T', ' ')} UTC`).join(', ')}.`,
    '',
  ];
  writeFileSync(new URL('../docs/effort-report.md', import.meta.url), lines.join('\n'));
  console.log(lines.join('\n'));
  process.exit(0);
}

// ─── Run ─────────────────────────────────────────────────────────────────

const { asUser, deleteUser, fn, usageOf, waitFor, URL: API, KEY, SERVICE } = await import('./lib/local.mjs');
const label = args.label ?? 'default';
const cap = Number(args.cap ?? 0.3) * 1e6;

/** A user with a login, created by the server (anonymous sign-ups are limited to 30 an hour). */
async function user() {
  const email = `eval-${crypto.randomUUID()}@example.test`;
  const password = crypto.randomUUID();
  const created = await (await fetch(`${API}/auth/v1/admin/users`, { method: 'POST', headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, email_confirm: true }) })).json();
  if (!created.id) throw new Error(`creating a user failed: ${JSON.stringify(created)}`);
  const id = created.id;
  const res = await fetch(`${API}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const data = await res.json();
  if (!data.access_token) throw new Error(`login failed: ${JSON.stringify(data)}`);
  return { id, token: data.access_token };
}

const results = [];
let spent = 0;
for (const testCase of CASES) {
  if (spent + 80_000 > cap) {
    console.log(`Stopped before "${testCase.name}": the cap of ${usd(cap)} would be passed (spent ${usd(spent)}).`);
    break;
  }
  const account = await user();
  const res = await fn(account.token, 'checkin-complete', { messages: testCase.messages });
  if (res.status !== 200 || !res.json?.checkin) {
    console.error(`"${testCase.name}": checkin-complete answered HTTP ${res.status} ${res.text.slice(0, 200)}`);
    process.exit(1);
  }
  const c = res.json.checkin;
  // Topic chunks: every chunk except the one for the whole check-in ('all').
  const chunks = (await asUser(account.token, 'GET', `checkin_chunks?checkin_id=eq.${c.id}&topic=neq.all&select=id`)).data?.length ?? 0;
  const rows = await waitFor(async () => {
    const all = await usageOf(account.id);
    return all.some((r) => r.task.startsWith('json')) ? all : null;
  });
  const call = (rows ?? []).find((r) => r.task.startsWith('json'));
  if (!call || call.cost_micro_usd === null) {
    console.error(`"${testCase.name}": no priced row in the cost log.`);
    process.exit(1);
  }
  const value = { stress: c.stress, sleep: c.sleep, mood: c.mood, risk: c.risk_level, themes: c.themes.join('+'), topics: chunks };
  const got = (name) => (/stress/.test(name) ? value.stress : /sleep/.test(name) ? value.sleep : /risk/.test(name) ? value.risk : /mood/.test(name) ? value.mood : /theme/.test(name) ? value.themes : /topics/.test(name) ? value.topics : undefined);
  const checks = Object.entries({ ...testCase.checks, ...FORM }).map(([name, test]) => {
    const ok = Boolean(test(c, { chunks }));
    return ok ? { name, ok } : { name, ok, got: got(name) };
  });
  const cost = (rows ?? []).reduce((sum, r) => sum + (r.cost_micro_usd ?? 0), 0);
  spent += cost;
  results.push({ name: testCase.name, model: call.model, checks, cost_micro_usd: cost, input_tokens: call.input_tokens, output_tokens: call.output_tokens, reasoning_tokens: call.reasoning_tokens, duration_ms: call.duration_ms });
  const failed = checks.filter((k) => !k.ok);
  console.log(`${failed.length ? 'FAIL' : 'PASS'}  ${testCase.name.padEnd(34)} ${checks.length - failed.length}/${checks.length}  ${usd(cost)}  reasoning ${call.reasoning_tokens}${failed.length ? `  ✗ ${failed.map((k) => `${k.name} (got ${k.got})`).join('; ')}` : ''}`);
  await deleteUser(account.id);
}

mkdirSync(DIR, { recursive: true });
writeFileSync(new URL(`effort-${label}.json`, DIR), `${JSON.stringify({ label, recorded_at: new Date().toISOString(), note: 'Rule checks and cost of scripted check-in conversations through checkin-complete; cost read from ai_usage.', cases: results }, null, 2)}\n`);
const passed = results.reduce((sum, r) => sum + r.checks.filter((k) => k.ok).length, 0);
const all = results.reduce((sum, r) => sum + r.checks.length, 0);
console.log(`\n${label}: ${passed}/${all} checks passed in ${results.length} cases, ${usd(spent)} spent`);
