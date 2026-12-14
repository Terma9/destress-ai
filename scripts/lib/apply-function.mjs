/**
 * Development helper: re-creates one function from a migration file in the
 * LOCAL database, without `supabase db reset` (which would empty the local
 * tables). Only for a migration that is still being written; a full
 * `npx supabase db reset` remains the real check.
 *
 * Usage: node scripts/lib/apply-function.mjs <migration.sql> <function name>
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [file, name] = process.argv.slice(2);
const sql = readFileSync(file, 'utf8');
const start = sql.search(new RegExp(`create (or replace )?function public\\.${name}\\(`));
if (start < 0) throw new Error(`No function public.${name} in ${file}`);
const end = sql.indexOf('\n$$;', start);
const statement = sql.slice(start, end + 4).replace(/^create function/, 'create or replace function');

execFileSync('docker', ['exec', '-i', 'supabase_db_destress-ai', 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], {
  input: `${statement}\nnotify pgrst, 'reload schema';\n`,
  stdio: ['pipe', 'inherit', 'inherit'],
});
