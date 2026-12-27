// Postgres when DATABASE_URL is set (production, multi-instance); otherwise an embedded
// Postgres (PGlite) so the app and the test suite run with zero external services.
import fs from 'node:fs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  max_overs INT NOT NULL DEFAULT 5,
  looping BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'live',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INT NOT NULL,
  innings INT NOT NULL,
  over_no INT NOT NULL,
  data JSONB NOT NULL,
  commentary TEXT,
  commentary_source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX IF NOT EXISTS balls_by_over ON balls (match_id, innings, over_no);

CREATE TABLE IF NOT EXISTS predictions (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  innings INT NOT NULL,
  over_no INT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points INT,
  actual_runs INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  scored_at TIMESTAMPTZ,
  UNIQUE (match_id, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS predictions_by_over ON predictions (match_id, innings, over_no);

CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_by_match ON chat_messages (match_id, id DESC);

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings INT NOT NULL,
  summary JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, innings)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  subscription JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL
);
`;

export async function createDb(config) {
  let db;
  if (config.databaseUrl) {
    const { default: pg } = await import('pg');
    // Hosted Postgres (Supabase, Neon, Render) needs TLS. Their certificates aren't in Node's
    // trust store, and recent pg versions treat "sslmode=require" in the URL as full
    // verification, so the URL flag is removed and TLS is configured here instead.
    const url = new URL(config.databaseUrl);
    const wantsTls = url.searchParams.has('sslmode') || /neon\.tech|supabase|render\.com/.test(url.hostname);
    url.searchParams.delete('sslmode');
    const ssl = wantsTls && url.searchParams.get('ssl') !== 'false' ? { rejectUnauthorized: false } : undefined;
    // Small pool: free-tier poolers (e.g. Supabase session mode) allow only a few clients.
    const pool = new pg.Pool({ connectionString: url.toString(), max: config.dbPoolMax || 5, ssl, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000 });
    pool.on('error', (err) => console.error('[db] idle client error', err.message)); // never crash on a dropped connection
    db = {
      kind: 'postgres',
      async query(sql, params = []) {
        const r = await pool.query(sql, params);
        return { rows: r.rows, rowCount: r.rowCount };
      },
      async exec(sql) {
        const client = await pool.connect();
        try {
          await client.query('SELECT pg_advisory_lock(424242)');
          await client.query(sql);
        } finally {
          await client.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
          client.release();
        }
      },
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = config.pgliteDir === 'memory' ? undefined : config.pgliteDir;
    if (dir) fs.mkdirSync(dir, { recursive: true });
    const lite = dir ? new PGlite(dir) : new PGlite();
    await lite.waitReady;
    db = {
      kind: 'pglite',
      async query(sql, params = []) {
        const r = await lite.query(sql, params);
        return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
      },
      exec: (sql) => lite.exec(sql),
      close: () => lite.close(),
    };
  }
  await db.exec(SCHEMA);
  return db;
}
