import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import app from '../src/index.mjs';

test('chargeback, crédito consumido e falha temporária preservam o ledger', {
  skip: !process.env.DATABASE_URL,
}, async t => {
  process.env.BUBBLE_INTEGRATION_KEY = 'local-test-integration-key-only';
  process.env.INTEGRITY_WRITES_ENABLED = 'true';
  process.env.MP_ACCESS_TOKEN = 'local-test-mercado-pago-token';
  process.env.MP_LIVE_MODE = 'false';
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => db.end());
  const orders = new Map();
  t.mock.method(globalThis, 'fetch', async url => {
    const order = orders.get(String(url).split('/').at(-1));
    if (!order || order.unavailable) return new Response(null, { status: 503 });
    return Response.json(order.body);
  });

  const post = (path, data) => app.fetch(new Request('https://test.local' + path, {
    method: 'POST',
    headers: { 'x-integration-key': process.env.BUBBLE_INTEGRATION_KEY },
    body: JSON.stringify(data),
  }));

  for (const spent of [0, 4, 10]) {
    const id = randomUUID().replaceAll('-', '');
    const wallet = 'qa-reversal-' + id;
    const orderId = 'ORDTST' + id.toUpperCase();
    const recarga = 'qa-recarga-' + id;
    const order = {
      body: {
        id: orderId, external_reference: recarga, country_code: 'BRA', currency: 'BRL',
        total_amount: '10.00', total_paid_amount: '10.00',
        status: 'processed', status_detail: 'accredited',
        transactions: { payments: [{ status: 'processed', status_detail: 'accredited', paid_amount: '10.00' }] },
      },
    };
    orders.set(orderId, order);
    assert.equal((await post('/internal/orders', {
      recarga_id: recarga, order_id: orderId, reference: recarga, user_id: wallet,
      amount_brl: '10.00', credits: 10,
    })).status, 200);
    const before = (await db.query(
      'SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1', [wallet],
    )).rows[0];
    assert.equal(before.balance, 0);
    const reconcile = () => post('/internal/orders/' + orderId + '/reconcile', {});
    const first = await Promise.all([reconcile(), reconcile()]);
    assert.deepEqual((await Promise.all(first.map(r => r.json()))).map(r => r.status).sort(),
      ['already_credited', 'credited']);
    if (spent > 0) {
      assert.equal((await post('/internal/wallets/entry', {
        user_id: wallet, operation_key: 'pub:qa-' + id, kind: 'publication', delta: -spent,
      })).status, 200);
    }

    order.unavailable = true;
    assert.equal((await reconcile()).status, 502);
    order.unavailable = false;
    Object.assign(order.body, { status: 'charged_back', status_detail: 'reimbursed' });
    const receipts = await Promise.all([reconcile(), reconcile()]);
    assert.ok(receipts.every(receipt => receipt.status === 200));

    const [actual] = (await db.query(`
      SELECT w.balance,w.restricted,i.incident_kind,i.status,i.reversed_credits,
        (SELECT count(*)::int FROM bubble_integrity.ledger WHERE operation_key=$3) AS reversals
      FROM bubble_integrity.wallets w
      JOIN bubble_integrity.payment_incidents i ON i.mp_order_id=$2
      WHERE w.bubble_user_id=$1
    `, [wallet, orderId, 'mp:reversal:' + orderId])).rows;
    assert.deepEqual(actual, {
      balance: spent === 0 ? 0 : 10 - spent,
      restricted: true,
      incident_kind: 'chargeback',
      status: spent === 0 ? 'reversed' : 'review_required',
      reversed_credits: spent === 0 ? 10 : 0,
      reversals: spent === 0 ? 1 : 0,
    });
  }
});
