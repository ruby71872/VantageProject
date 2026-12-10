import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { query } from './postgres.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function initializeDatabase() {
  const migrationPath = path.join(rootDir, 'supabase', 'migrations', '001_vantage_schema.sql');
  const migration = fs.readFileSync(migrationPath, 'utf8');
  await query(migration);
}
