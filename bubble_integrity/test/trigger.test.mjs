import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../src/index.mjs';
import pg from "pg";

const endpoint = 'https://caronex.example/triggers/development/payment-sweep';

test('unauthenticated request does not reach the payment sweep', async () => {
  const res = await handler.fetch(new Request(endpoint, { method: 'POST', body: '{}' }));
  assert.equal(res.status, 401);
});

test('sweep is disabled when Mercado Pago is not in sandbox', async () => {
  const id = 'fixture-invocation-only';
  const req = new Request(endpoint, {
    method: 'POST',
    headers: { 'x-neon-trigger-invocation-id': id, 'content-type': 'application/json' },
    body: JSON.stringify({
      version: 1, invocation_id: id,
      trigger: { type: 'schedule', id: 'fixture-trigger', name: 'caronex-dev-payment-sweep' },
      data: { scheduled_at: '2026-12-02T20:45:00Z' },
    }),
  });
  const old = process.env.MP_LIVE_MODE;
  process.env.MP_LIVE_MODE = 'true';
  try {
    assert.equal((await handler.fetch(req)).status, 503);
  } finally {
    if (old === undefined) delete process.env.MP_LIVE_MODE;
    else process.env.MP_LIVE_MODE = old;
  }
});

test('an approved sandbox order is credited once across two scheduled checks', async (t) => {
  const order = {
    mp_order_id: 'ORDTSTFIXTURE', bubble_recarga_id: 'fixture-topup', external_reference: 'fixture-reference',
    bubble_user_id: 'fixture-wallet', amount_brl: '50.00', credits: 10, checkout_channel: 'pix', state: 'pending',
  };
  let balance = 4;
  let grants = 0;
  let grantBalance;
  const env = { MP_LIVE_MODE: 'false', MP_ACCESS_TOKEN: 'fixturecredential1234', INTEGRITY_WRITES_ENABLED: 'true' };
  const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: order.mp_order_id, external_reference: order.external_reference, country_code: 'BRA',
    total_amount: '50.00', total_paid_amount: '50.00', status: 'processed', status_detail: 'accredited',
    transactions: { payments: [{ status: 'processed', status_detail: 'accredited', paid_amount: '50.00' }] },
  }));
  t.mock.method(pg.Pool.prototype, 'query', async (sql, params) => {
    if (sql.includes('WITH due')) {
      assert.deepEqual(params, [10, true]);
      return { rows: [order] };
    }
    if (sql.startsWith('SELECT 1')) return { rows: [{}] };
    if (sql.startsWith('UPDATE bubble_integrity.payment_checks')) return { rows: [] };
    throw new Error('Unexpected query');
  });
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({
    release() {},
    async query(sql, params) {
      if (['BEGIN', 'COMMIT'].includes(sql)) return { rows: [] };
      if (sql.includes('FROM bubble_integrity.orders')) return { rows: [order] };
      if (sql.includes('SELECT delta,balance_after FROM bubble_integrity.ledger')) {
        assert.deepEqual(params, ['mp:order:ORDTSTFIXTURE', 'fixture-wallet']);
        return { rows: [{ delta: 10, balance_after: grantBalance }] };
      }
      if (sql.includes('SELECT balance')) return { rows: [{ balance }] };
      if (sql.startsWith('INSERT INTO bubble_integrity.wallets')) {
        assert.deepEqual(params, [order.bubble_user_id]);
      } else if (sql.startsWith('UPDATE bubble_integrity.wallets')) balance = params[0];
      else if (sql.startsWith('INSERT INTO bubble_integrity.ledger')) {
        assert.equal(params[0], 'mp:order:ORDTSTFIXTURE');
        grants += 1;
        grantBalance = params[3];
      } else if (sql.startsWith('UPDATE bubble_integrity.orders')) order.state = 'credited';
      else throw new Error('Unexpected query');
      return { rows: [] };
    },
  }));
  const makeRequest = id => new Request(endpoint, {
    method: 'POST', headers: { 'x-neon-trigger-invocation-id': id, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, invocation_id: id,
      trigger: { type: 'schedule', id: 'fixture-trigger', name: 'caronex-dev-payment-sweep' },
      data: { scheduled_at: '2026-12-02T20:45:00Z' } }),
  });
  const first = await handler.fetch(makeRequest('fixture-invocation1'));
  assert.deepEqual(await first.json(), { processed: 1, counts: { credited: 1 } });
  balance = 99; // Another operation moved the wallet after this payment.
  const repeated = await handler.fetch(makeRequest('fixture-invocation2'));
  assert.deepEqual(await repeated.json(), { processed: 1, counts: { already_credited: 1 } });
  assert.equal(grants, 1);
  assert.equal(grantBalance, 14);
  assert.equal(balance, 99);
});
