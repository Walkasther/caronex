import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import app from '../src/index.mjs';

test('PostgreSQL: avaliações, débito e webhook concorrentes mantêm efeito único', {
  skip: !process.env.DATABASE_URL,
}, async () => {
  process.env.BUBBLE_INTEGRATION_KEY = 'local-test-integration-key-only';
  process.env.MP_WEBHOOK_SECRET = 'local-test-mercado-pago-secret';
  process.env.MP_ACCESS_TOKEN = 'local-test-access-token-not-real';
  process.env.MP_LIVE_MODE = 'false';
  process.env.INTEGRITY_WRITES_ENABLED = 'true';
  const nonce = randomUUID().replaceAll('-', '');
  const user = `user-${nonce}`;
  const trip = `trip-${nonce}`;
  const recarga = `rec-${nonce}`;
  const orderId = `ORD${nonce.toUpperCase()}`;
  const headers = { 'x-integration-key': process.env.BUBBLE_INTEGRATION_KEY };
  let state = 'pending';
  let providerOverride = {};
  let providerUnavailable = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url !== `https://api.mercadopago.com/v1/orders/${orderId}` || providerUnavailable)
      return new Response(null, { status: 503 });
    const approved = state === 'approved';
    return new Response(JSON.stringify({
      id: orderId, external_reference: recarga, country_code: 'BRA', total_amount: '12.00',
      total_paid_amount: approved ? '12.00' : '0.00',
      status: approved ? 'processed' : state,
      status_detail: approved ? 'accredited' : state,
      transactions: { payments: [{ status: approved ? 'processed' : state,
        status_detail: approved ? 'accredited' : state, paid_amount: approved ? '12.00' : '0.00' }] },
      ...providerOverride,
    }), { status: 200 });
  };
  const post = (path, data, extraHeaders = headers) => app.fetch(new Request(`https://test.local${path}`, {
    method: 'POST', headers: extraHeaders, body: JSON.stringify(data),
  }));
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  try {
    assert.equal((await post('/internal/wallets/seed', { user_id: user, balance: 3 })).status, 200);
    const review = { trip_id: trip, author_id: user, subject_id: `driver-${nonce}`, stars: 5, comment: 'Boa viagem' };
    const reviews = await Promise.all(Array.from({ length: 12 }, () => post('/internal/reviews', review)));
    assert.ok(reviews.every(r => r.status === 200));
    assert.equal((await Promise.all(reviews.map(r => r.json()))).filter(r => r.created).length, 1);
    const debit = { user_id: user, operation_key: `pub:${trip}`, delta: -1, kind: 'publication' };
    const debits = await Promise.all(Array.from({ length: 12 }, () => post('/internal/wallets/entry', debit)));
    assert.ok(debits.every(r => r.status === 200));
    assert.equal((await Promise.all(debits.map(r => r.json()))).filter(r => !r.repeated).length, 1);
    const admin = { user_id: user, operation_key: `admin:${trip}`, delta: 1, kind: 'admin' };
    assert.equal((await post('/internal/wallets/entry', admin)).status, 200);
    const retryAfterAdmin = await (await post('/internal/wallets/entry', debit)).json();
    assert.deepEqual(retryAfterAdmin, { balance: 3, repeated: true });
    assert.equal((await post('/internal/orders', { recarga_id: recarga, order_id: orderId, reference: recarga,
      user_id: user, amount_brl: '12.00', credits: 12 })).status, 200);

    const ts = '1780000000';
    const requestId = `req-${nonce}`;
    const hash = createHmac('sha256', process.env.MP_WEBHOOK_SECRET)
      .update(`id:${orderId};request-id:${requestId};ts:${ts};`).digest('hex');
    const signed = { 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${hash}` };
    const event = { type: 'order', data: { id: orderId }, live_mode: false };
    const route = `/webhooks/mercadopago/orders?data.id=${orderId}`;
    assert.equal((await post(route, event, {})).status, 401);
    assert.equal((await post(route, event, { ...signed, 'x-signature': `ts=${ts},v1=${'0'.repeat(64)}` })).status, 401);
    assert.equal((await post(route, { ...event, live_mode: true }, signed)).status, 400);
    assert.equal((await (await post(route, event, signed)).json()).status, 'not_accredited');
    state = 'rejected';
    assert.equal((await (await post(route, event, signed)).json()).status, 'not_accredited');
    state = 'canceled';
    providerOverride = { status_detail: 'expired' };
    assert.equal((await (await post(route, event, signed)).json()).status, 'not_accredited');
    state = 'approved';
    for (const mismatch of [
      { external_reference: 'different-reference' },
      { total_amount: '11.99' },
      { currency: 'USD' },
    ]) {
      providerOverride = mismatch;
      assert.equal((await post(route, event, signed)).status, 409);
    }
    providerOverride = {};
    providerUnavailable = true;
    assert.equal((await post(route, event, signed)).status, 502);
    providerUnavailable = false;
    const notifications = await Promise.all([
      ...Array.from({ length: 10 }, () => post(route, event, signed)),
      post('/internal/orders/'+orderId+'/reconcile', {}),
      post('/internal/orders/'+orderId+'/reconcile', {}),
    ]);
    assert.ok(notifications.every(r => r.status === 200));
    assert.equal((await Promise.all(notifications.map(r => r.json()))).filter(r => r.status === 'credited').length, 1);
    assert.equal((await (await post(route, event, signed)).json()).status, 'already_credited');
    state = 'pending';
    assert.equal((await (await post(route, { ...event, action: 'order.created' }, signed)).json()).status, 'already_credited');
    const { rows: wallets } = await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1', [user]);
    const { rows: ledgers } = await db.query('SELECT kind, count(*)::integer AS total FROM bubble_integrity.ledger WHERE bubble_user_id=$1 GROUP BY kind', [user]);
    const { rows: rated } = await db.query('SELECT count(*)::integer AS total FROM bubble_integrity.reviews WHERE bubble_trip_id=$1', [trip]);
    assert.equal(wallets[0].balance, 15);
    assert.deepEqual(Object.fromEntries(ledgers.map(x => [x.kind, x.total])), { publication: 1, admin: 1, mercado_pago: 1 });
    assert.equal(rated[0].total, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await db.end();
  }
});
