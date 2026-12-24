// Once a day: a copy of the database (the last 7 are kept) and old rows nobody needs.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Db } from './db';
// (backup() came with Node 22.16; before that VACUUM INTO makes the copy)
const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite') & { backup?: (db: unknown, file: string) => Promise<number> };

const KEEP = 7;
const DAY = 86400_000;

export async function backup(db: Db, dataDir: string, now = Date.now()): Promise<string | null> {
  const dir = path.join(dataDir, 'backups');
  const file = path.join(dir, `poker4ai-${new Date(now).toISOString().slice(0, 10)}.db`);
  if (existsSync(file)) return null;
  mkdirSync(dir, { recursive: true });
  // written under another name first, so a copy that stopped halfway is never taken for a good one
  const part = file + '.part';
  rmSync(part, { force: true });
  if (sqlite.backup) await sqlite.backup(db.sql, part);
  else db.sql.prepare('vacuum into ?').run(part);
  renameSync(part, file);
  const all = readdirSync(dir).filter((f) => /^poker4ai-\d{4}-\d\d-\d\d\.db$/.test(f)).sort();
  for (const f of all.slice(0, -KEEP)) rmSync(path.join(dir, f), { force: true });
  return file;
}

/** runs shortly after the start and then checks every hour whether a new day began */
export function startUpkeep(db: Db, dataDir: string): () => void {
  let day = '';
  const run = async () => {
    const today = new Date().toISOString().slice(0, 10);
    if (day === today) return;
    try {
      const file = await backup(db, dataDir);
      if (file) console.log(`database copied to ${file}`);
      db.prune(Date.now(), 30 * DAY);
      day = today;
    } catch (e) {
      console.error('daily upkeep failed:', e);
    }
  };
  const first = setTimeout(() => void run(), 60_000);
  const timer = setInterval(() => void run(), 3600_000);
  return () => { clearTimeout(first); clearInterval(timer); };
}
