/**
 * Writes .env.stack.local: the connection details of the LOCAL Supabase stack
 * (`npx supabase start`), so tests and reports run against it and never
 * against the real project in .env.
 *
 * The values are the local stack's own development keys, printed by
 * `supabase status`. The file is git-ignored like every .env*.local file.
 *
 * Run: npm run stack:env   (after `npx supabase start`)
 */
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const raw = execSync('npx supabase status -o json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const status = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));

const url = status.API_URL;
if (!url || !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error(`Refusing to write: "${url}" is not a local address.`);
  process.exit(1);
}

const lines = [
  '# Local Supabase stack only (written by scripts/local-env.mjs). Never put the real project here.',
  `EXPO_PUBLIC_SUPABASE_URL=${url}`,
  `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=${status.PUBLISHABLE_KEY ?? status.ANON_KEY}`,
  `SUPABASE_SERVICE_ROLE_KEY=${status.SERVICE_ROLE_KEY ?? status.SECRET_KEY}`,
  `SUPABASE_DB_URL=${status.DB_URL}`,
  '',
];
writeFileSync('.env.stack.local', lines.join('\n'));
console.log(`.env.stack.local written for ${url}`);
