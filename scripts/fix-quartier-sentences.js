#!/usr/bin/env node
/**
 * One-off correction (2026-12-03, owner go-ahead): four live listings carry a
 * sentence or a city in `quartier`, which the cards then print as the place
 * ("Terminus,non loin de entrée terminus…, Lemba"). The quartier keeps the
 * agent's place name; the rest of the agent's own words move to `reference`
 * (root CLAUDE.md: "The quartier holds a place name; a landmark goes to
 * reference"). Nothing is invented: every value below is the agent's text.
 *
 * Writes Postgres `properties` AND the engine's SQLite `listings` row(s) for
 * the same property (`remote_property_id`), so the next sync cannot write the
 * old value back. Each UPDATE is guarded on the value read, so a listing an
 * agent or admin changed meanwhile is left alone and reported.
 *
 *   node -r dotenv/config scripts/fix-quartier-sentences.js           # dry run
 *   node -r dotenv/config scripts/fix-quartier-sentences.js --write
 */
const Database = require('better-sqlite3');
const { Pool } = require('pg');

const WRITE = process.argv.includes('--write');

// id → { from: the quartier as stored, quartier: the place name (null = none
// stated), landmark: the agent's words that belong in reference }.
const FIXES = [
  { id: 2059, from: 'Terminus,non loin de entrée terminus et à proximité de by pass.', quartier: 'Terminus', landmark: 'non loin de entrée terminus et à proximité de by pass' },
  { id: 1896, from: 'Industriel,sur boulevard lumumba', quartier: 'Industriel', landmark: 'sur boulevard lumumba' },
  // A street, not a quartier; the reference already says "Av. De la Révolution".
  { id: 1303, from: "Sur l'avenue de la Révolution", quartier: null, landmark: null },
  // "Kolwezi" is the city (the label already ends with it); RVA is the place.
  { id: 1311, from: 'Kolwezi,  RVA', quartier: 'RVA', landmark: null },
];

function joinReference(existing, landmark) {
  const current = String(existing || '').trim();
  if (!landmark) return current || null;
  if (current.toLowerCase().includes(landmark.toLowerCase())) return current;
  return current ? `${current} ; ${landmark}` : landmark;
}

async function main() {
  const dbPath = process.env.DB_PATH;
  if (!dbPath) throw new Error('DB_PATH is not set: run with node -r dotenv/config from the engine directory.');
  const sqlite = new Database(dbPath, { fileMustExist: true });
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: { rejectUnauthorized: false },
    max: 1,
  });
  console.log(`${WRITE ? 'WRITE' : 'DRY RUN'} — Postgres ${process.env.DB_HOST}, SQLite ${dbPath}`);
  const client = await pool.connect();
  try {
    for (const fix of FIXES) {
      const { rows } = await client.query('SELECT id, quartier, reference FROM properties WHERE id = $1', [fix.id]);
      const row = rows[0];
      if (!row) {
        console.log(`#${fix.id}: not found — skipped`);
        continue;
      }
      if (row.quartier !== fix.from) {
        console.log(`#${fix.id}: quartier is now ${JSON.stringify(row.quartier)}, not the sentence read earlier — left alone`);
        continue;
      }
      const reference = joinReference(row.reference, fix.landmark);
      console.log(`#${fix.id}: quartier ${JSON.stringify(row.quartier)} → ${JSON.stringify(fix.quartier)}; reference ${JSON.stringify(row.reference)} → ${JSON.stringify(reference)}`);
      const local = sqlite.prepare('SELECT id, quartier, reference FROM listings WHERE remote_property_id = ?').all(fix.id);
      for (const l of local) console.log(`   SQLite listing ${l.id}: quartier ${JSON.stringify(l.quartier)}, reference ${JSON.stringify(l.reference)}`);
      if (!WRITE) continue;

      await client.query('BEGIN');
      const done = await client.query(
        `UPDATE properties SET quartier = $2, reference = $3, updated_at = NOW()
          WHERE id = $1 AND quartier = $4 AND reference IS NOT DISTINCT FROM $5`,
        [fix.id, fix.quartier, reference, fix.from, row.reference],
      );
      await client.query('COMMIT');
      const sq = sqlite.prepare(
        `UPDATE listings SET quartier = @quartier, reference = @reference
          WHERE remote_property_id = @id AND (quartier = @from OR quartier IS NULL OR quartier = @quartier)`,
      ).run({ id: fix.id, quartier: fix.quartier, reference, from: fix.from });
      console.log(`   written: Postgres ${done.rowCount} row, SQLite ${sq.changes} row(s)`);
    }
  } finally {
    client.release();
    await pool.end();
    sqlite.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
