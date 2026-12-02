'use strict';
/* ── Lost orders: drop the country code from the phone ────────────────────────
   Lost-order sheets often carry "201015718100" / "+20…" / "0020…", so the same
   customer never matched her other orders (repeat-customer counts and the
   3-day duplicate check compare digits). New imports are normalised on the way
   in (routes/orders.js POST /bulk → utils/phone.egyptLocal); this fixes the
   ones already in.

   Only a field that is nothing but ONE Egyptian mobile changes; two numbers,
   text, landlines and junk stay exactly as typed. Every old value is saved
   first in orders_phone_backup_20261203, and each row is changed only while it
   still holds that old value. Nothing is deleted.

     node src/scripts/fixLostOrderPhones.js            → dry run (counts only)
     node src/scripts/fixLostOrderPhones.js --apply    → backup + change
     node src/scripts/fixLostOrderPhones.js --undo     → put the old values back */
process.chdir(require('path').join(__dirname, '..', '..'));
require('dotenv').config({ quiet: true });
const { Client } = require('pg');
const { egyptLocal } = require('../utils/phone');

const BACKUP = 'orders_phone_backup_20261203';
const mode = process.argv.includes('--apply') ? 'apply' : process.argv.includes('--undo') ? 'undo' : 'dry';

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    if (mode === 'undo') {
      await c.query('BEGIN');
      const r = await c.query(
        `UPDATE orders o SET "Phone" = b.old_phone
           FROM ${BACKUP} b
          WHERE o.id = b.order_id AND o."Phone" = b.new_phone`);
      await c.query('COMMIT');
      console.log(`undo: ${r.rowCount} phones restored`);
      return;
    }

    const { rows } = await c.query(
      `SELECT id, "Phone" AS phone FROM orders
        WHERE is_lost_order = true AND "Phone" IS NOT NULL
          AND translate("Phone", '٠١٢٣٤٥٦٧٨٩', '0123456789') ~ '^[[:space:]+(]*(00)?2'`);
    const changes = rows
      .map((r) => ({ id: r.id, old: r.phone, neu: egyptLocal(r.phone) }))
      .filter((x) => x.neu !== x.old);
    console.log(`lost orders starting with 2/+2/002: ${rows.length} · will change: ${changes.length} · left as typed: ${rows.length - changes.length}`);
    for (const x of changes.slice(0, 8)) console.log(`  #${x.id}  ${x.old}  →  ${x.neu}`);
    const left = rows.filter((r) => egyptLocal(r.phone) === r.phone).slice(0, 8);
    for (const r of left) console.log(`  kept #${r.id}  ${r.phone}`);
    if (mode === 'dry' || !changes.length) { console.log(mode === 'dry' ? '(dry run — nothing changed)' : 'nothing to change'); return; }

    await c.query('BEGIN');
    await c.query(`CREATE TABLE IF NOT EXISTS ${BACKUP} (
      order_id INTEGER PRIMARY KEY, old_phone TEXT NOT NULL, new_phone TEXT NOT NULL, changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await c.query(
      `INSERT INTO ${BACKUP} (order_id, old_phone, new_phone)
       SELECT * FROM unnest($1::int[], $2::text[], $3::text[])
       ON CONFLICT (order_id) DO NOTHING`,
      [changes.map((x) => x.id), changes.map((x) => x.old), changes.map((x) => x.neu)]);
    const r = await c.query(
      `UPDATE orders o SET "Phone" = v.neu
         FROM unnest($1::int[], $2::text[], $3::text[]) AS v(id, old, neu)
        WHERE o.id = v.id AND o."Phone" = v.old AND o.is_lost_order = true`,
      [changes.map((x) => x.id), changes.map((x) => x.old), changes.map((x) => x.neu)]);
    await c.query('COMMIT');
    console.log(`applied: ${r.rowCount} phones changed (backup: ${BACKUP})`);
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('failed, nothing changed:', e.message);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
})();
