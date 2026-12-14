/**
 * Runs several test scripts one after the other against the LOCAL stack and
 * prints one line per suite at the end.
 *
 * Run: npm run test:money       the money layer's suites (functions on the fakes: npm run mocks + npm run functions:mock)
 *      npm run test:app:local   the app's original suites, against the local stack instead of the
 *                               hosted project (functions with a real OpenAI key: npm run functions:live;
 *                               these make live AI calls, about $0.25 in total)
 *      node scripts/run-suites.mjs rls checkin   any selection
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const GROUPS = {
  money: ['cost-log', 'budget', 'entitlements', 'reconciliation', 'stats', 'apple', 'alerts'],
  app: ['rls', 'checkin', 'deep-dives', 'rag', 'untangle', 'community'],
};
const names = process.argv.slice(2).flatMap((name) => GROUPS[name] ?? [name]);
if (!names.length) {
  console.error('Usage: node scripts/run-suites.mjs <money | app | suite names…>');
  process.exit(1);
}
if (!existsSync('.env.stack.local')) {
  console.error('.env.stack.local is missing. Create it with: npm run stack:env');
  process.exit(1);
}

const results = [];
for (const name of names) {
  console.log(`\n━━━ ${name} ━━━`);
  const started = Date.now();
  const run = spawnSync(process.execPath, ['--env-file=.env.stack.local', `scripts/test-${name}.mjs`], { encoding: 'utf8' });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  process.stdout.write(output);
  const summary = output.trim().split('\n').reverse().find((line) => /\d+\s*(\/|of)\s*\d+|passed|failed/i.test(line)) ?? '(no summary line)';
  results.push({ name, ok: run.status === 0, summary: summary.trim(), seconds: Math.round((Date.now() - started) / 1000) });
}

console.log('\n━━━ Summary ━━━');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(16)} ${r.summary}  (${r.seconds} s)`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
