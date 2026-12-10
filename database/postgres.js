import pg from 'pg';

const { Pool } = pg;
// PostgreSQL BIGINT identifiers are safely represented as JS numbers for this app's generated IDs.
pg.types.setTypeParser(20, (value) => Number(value));
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required. Configure the Supabase PostgreSQL connection string in the hosting environment.');
}

const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX) || 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  options: '-c search_path=vantage,public',
});

pool.on('error', (error) => console.error('Unexpected PostgreSQL pool error:', error));

export function query(text, params = []) {
  return pool.query(text, params);
}

export async function withTransaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDatabase() {
  await pool.end();
}

export default pool;
