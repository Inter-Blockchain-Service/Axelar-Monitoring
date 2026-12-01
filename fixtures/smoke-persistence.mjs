/**
 * Smoke test: save/load app_snapshots round-trip.
 * Usage: DATABASE_URL=postgres://... node fixtures/smoke-persistence.mjs
 */
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });

async function main() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_snapshots (
      key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const payload = {
    signStatus: [3, 3, 0, 3],
    alertState: { isLowSignRate: true, lastAlertedSignRate: 97.2 },
  };

  await pool.query(
    `INSERT INTO app_snapshots (key, payload, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE
       SET payload = EXCLUDED.payload, updated_at = now()`,
    ['smoke_test', JSON.stringify(payload)]
  );

  const result = await pool.query(
    `SELECT payload FROM app_snapshots WHERE key = $1`,
    ['smoke_test']
  );

  const loaded = result.rows[0]?.payload;
  if (!loaded || loaded.alertState?.isLowSignRate !== true || loaded.signStatus?.[2] !== 0) {
    console.error('Smoke test FAILED — unexpected payload:', loaded);
    process.exit(1);
  }

  await pool.query(`DELETE FROM app_snapshots WHERE key = $1`, ['smoke_test']);
  console.log('Smoke test OK — Postgres snapshot round-trip works');
}

main()
  .catch((err) => {
    console.error('Smoke test FAILED:', err);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
