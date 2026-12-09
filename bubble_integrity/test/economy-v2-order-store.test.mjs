import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { insertV2Order, parseCheckoutV2Request } from '../src/economy-v2-checkout.mjs';

const env = process.env.DATABASE_URL;
const dbUrl = env ? new URL(env) : null;
const disposable = dbUrl && ['127.0.0.1', 'localhost', '[::1]'].includes(dbUrl.hostname)
  && dbUrl.pathname === '/caronex_test';

test('disposable PostgreSQL: v2 records exact price snapshot, retries do not replace it and v1 stays intact',
  { skip: !disposable && 'requires the disposable local caronex_test database' }, async () => {
    const id = randomUUID().replaceAll('-', '');
    const database = 'caronex_econv2_' + id;
    const isolatedUrl = new URL(dbUrl);
    isolatedUrl.pathname = '/' + database;
    const control = new pg.Client({ connectionString: env });
    let db;
    let created = false;
    try {
      await control.connect();
      await control.query('CREATE DATABASE ' + database);
      created = true;
      db = new pg.Client({ connectionString: isolatedUrl.toString() });
      await db.connect();
      const apply = async path => db.query(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
      await apply('schema.sql');
      await apply('migrations/004_checkout_card_channel.sql');
      await db.query("INSERT INTO bubble_integrity.wallets (bubble_user_id,balance) VALUES ('fixture-user',19)");
      await db.query(`INSERT INTO bubble_integrity.orders
        (bubble_recarga_id,mp_order_id,external_reference,bubble_user_id,amount_brl,credits,checkout_channel)
        VALUES ('legacy-order','ORDTSTLEGACYSTORE','ref-legacy','fixture-user',50,10,'pix')`);
      await apply('migrations/011_economy_v2_order_snapshot.sql');
      await apply('migrations/011_economy_v2_order_snapshot.sql');

      const before = (await db.query(`SELECT
        amount_brl,credits,price_version,price_pack_id,state
        FROM bubble_integrity.orders WHERE bubble_recarga_id='legacy-order'`)).rows[0];
      assert.deepEqual(before, { amount_brl: '50.00', credits: 10, price_version: null,
        price_pack_id: null, state: 'pending' });

      const real = parseCheckoutV2Request('register', {
        recarga_id: 'fixture-v2-order', order_id: 'ORDTSTFIXTURE123457', reference: 'ref-v2',
        user_id: 'fixture-user', price_version: 2, pack_id: 'custom', custom_credits: 101,
        amount_brl: '25.25', credits: 101,
      });
      assert.ok(real.quote);
      await insertV2Order(db, real.order, 'card', real.quote);
      await insertV2Order(db, real.order, 'card', real.quote);
      const { rows } = await db.query(`SELECT amount_brl,credits,checkout_channel,price_version,price_pack_id,state
        FROM bubble_integrity.orders WHERE bubble_recarga_id='fixture-v2-order'`);
      assert.deepEqual(rows, [{ amount_brl: '25.25', credits: 101, checkout_channel: 'card',
        price_version: 2, price_pack_id: 'custom', state: 'pending' }]);

      await assert.rejects(() => db.query(`UPDATE bubble_integrity.orders SET amount_brl=22.25
        WHERE bubble_recarga_id='fixture-v2-order'`), { code: '23514' });
      await assert.rejects(() => db.query(`UPDATE bubble_integrity.orders SET price_pack_id='brl-5'
        WHERE bubble_recarga_id='fixture-v2-order'`), { code: '23514' });
      const { rows: [summary] } = await db.query(`SELECT balance,
        (SELECT count(*)::int FROM bubble_integrity.ledger) AS credits_granted
        FROM bubble_integrity.wallets WHERE bubble_user_id='fixture-user'`);
      assert.deepEqual(summary, { balance: 19, credits_granted: 0 });
    } finally {
      try {
        if (db) await db.end();
        if (created) await control.query('DROP DATABASE ' + database);
      } finally { await control.end(); }
    }
  });
