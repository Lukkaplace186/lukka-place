#!/usr/bin/env node
/**
 * scripts/backfill-public-descriptions.js — rewrite the public description
 * of live WhatsApp listings as estate-agent prose (services/listingDescription.js,
 * 2026-12-02). Runs on the VPS: the agents' original messages are in the
 * production SQLite (`listings.raw_text`).
 *
 * Which listings: published engine rows whose property is public
 * (`status = 1 AND approve_status = 1`). Left alone, and counted:
 *   - properties with no engine row (made in the web form: the agent wrote
 *     that description themselves);
 *   - a description someone edited after the engine wrote it (it no longer
 *     equals what the engine would publish without prose): an agent's or the
 *     team's own words are not overwritten.
 *
 * Usage (dry run by default — it still spends the model calls, that is the
 * point: the output is what you review):
 *   node -r dotenv/config scripts/backfill-public-descriptions.js --limit 10
 *   node -r dotenv/config scripts/backfill-public-descriptions.js --ids 682,1651
 *   node -r dotenv/config scripts/backfill-public-descriptions.js --write
 *   --out <file.json>   also save every before/after (dry run or write)
 *
 * Writes SQLite first (so the next sync keeps the text), then Postgres,
 * guarded on the description it read.
 */

const fs = require('fs');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}

async function main() {
  const write = process.argv.includes('--write');
  const limit = Number(arg('--limit')) || null;
  const ids = (arg('--ids') || '').split(',').map((v) => Number(v.trim())).filter(Boolean);
  const out = arg('--out');
  const showSource = process.argv.includes('--show-source');

  const db = require('../services/db');
  const pg = require('../services/postgres');
  const ld = require('../services/listingDescription');
  if (!pg.isConfigured || !pg.getPool) throw new Error('services/postgres.js does not expose getPool');
  const pool = pg.getPool();

  const { rows: live } = await pool.query(
    `SELECT p.id, pc.description
       FROM properties p
       JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = 20
      WHERE p.status = 1 AND p.approve_status = 1
      ORDER BY p.id DESC`,
  );
  const current = new Map(live.map((r) => [Number(r.id), r.description]));

  let rows = db.db
    .prepare("SELECT * FROM listings WHERE status = 'published' AND remote_property_id IS NOT NULL ORDER BY remote_property_id DESC")
    .all()
    .map(db.parseRow)
    .filter((r) => current.has(Number(r.remote_property_id)));
  const engineRows = rows.length;
  if (ids.length) rows = rows.filter((r) => ids.includes(Number(r.remote_property_id)));

  const report = {
    mode: write ? 'write' : 'dry-run',
    live: current.size,
    withEngineRow: engineRows,
    noEngineRow: current.size - engineRows,
    selected: rows.length,
    editedByHand: [],
    written: 0,
    refused: [],
    failed: [],
    costUsd: 0,
    changes: [],
  };

  let done = 0;
  for (const row of rows) {
    if (limit && done >= limit) break;
    const propertyId = Number(row.remote_property_id);
    const before = current.get(propertyId);
    const kindLabel = pg.PROPERTY_TYPE_LABELS_FR?.[row.property_type] || null;

    const engineText = pg.buildDescription({ ...row, public_description: null });
    const ownProse = row.public_description ? pg.buildDescription(row) : null;
    if (before !== engineText && before !== ownProse) {
      report.editedByHand.push(propertyId);
      continue;
    }

    done += 1;
    const result = await ld.writeDescription(row, { kindLabel });
    if (!result.text && !result.error) {
      const plain = ld.plainDescription(result.facts);
      if (plain) { result.text = plain; result.plain = true; }
    }
    report.costUsd += result.cost || 0;
    if (!result.text) {
      (result.error ? report.failed : report.refused).push({ propertyId, why: result.error || result.problems, draft: result.draft || null });
      console.log(`#${propertyId} not written: ${result.error || result.problems.join(', ')}`);
      continue;
    }

    const after = pg.buildDescription({ ...row, public_description: result.text });
    report.changes.push({ propertyId, listingId: row.id, before, after, how: result.plain ? 'plain' : result.salvaged ? 'salvaged' : 'written' });
    console.log(`\n=== #${propertyId} ===${showSource ? `\nMESSAGE : ${result.source.replace(/\s+/g, ' ')}` : ''}\nAVANT : ${before}\nAPRÈS :\n${after}`);

    if (!write) continue;
    const hash = ld.factsHash(ld.listingFacts(row, { kindLabel }), ld.sourceText(row));
    db.db.prepare(
      `UPDATE listings SET public_description = ?, public_description_hash = ?, public_description_at = datetime('now') WHERE id = ?`,
    ).run(result.text, hash, row.id);
    const { rowCount } = await pool.query(
      `UPDATE property_contents SET description = $1, updated_at = NOW()
        WHERE property_id = $2 AND language_id = 20 AND description IS NOT DISTINCT FROM $3`,
      [after, propertyId, before],
    );
    if (rowCount) report.written += 1;
    else console.log(`#${propertyId} changed while we worked — Postgres left as found (the next sync publishes the prose)`);
  }

  const summary = { ...report, changes: report.changes.length, editedByHand: report.editedByHand.length, costUsd: Number(report.costUsd.toFixed(3)) };
  console.log(`\n${JSON.stringify(summary, null, 2)}`);
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  await pool.end?.();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
