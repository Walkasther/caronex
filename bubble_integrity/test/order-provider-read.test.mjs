import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import handler from '../src/index.mjs';

test('payment sweep reuses a verified sandbox order when a second provider request would fail', async (t) => {
  const env = {
    MP_ACCESS_TOKEN: 'local-fixture-credential',
    BUBBLE_INTEGRATION_KEY: 'local-fixture-integration-key',
    INTEGRITY_WRITES_ENABLED: 'true',
  };
  const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const order = {
    mp_order_id: 'ORDTSTFIXTURE-waiting', external_reference: 'fixture-reference',
    amount_brl: '50.00', state: 'pending',
  };
  let lookups = 0;
  let recordedState;
  t.mock.method(globalThis, 'fetch', async () => {
    lookups++;
    if (lookups > 1) return new Response(null, { status: 503 });
    return Response.json({
      id: order.mp_order_id, external_reference: order.external_reference,
      country_code: 'BRA', total_amount: '50.00',
      status: 'action_required', status_detail: 'waiting_transfer',
    });
  });
  t.mock.method(pg.Pool.prototype, 'query', async (sql, params) => {
    if (sql.includes('WITH due')) return { rows: [order] };
    if (sql.startsWith('SELECT 1')) return { rows: [order] };
    if (sql.includes('last_provider_status=$2')) { recordedState = params[1]; return { rows: [] }; }
    if (sql.includes('SET last_error=$2')) return { rows: [] };
    assert.fail('Unexpected pool query');
  });
  const transactionSql = [];
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({
    release() {},
    async query(sql) {
      transactionSql.push(sql);
      return { rows: sql.startsWith('SELECT *') ? [order] : [] };
    },
  }));
  const response = await handler.fetch(new Request('https://local.test/internal/payments/sweep', {
    method: 'POST', headers: { 'x-integration-key': env.BUBBLE_INTEGRATION_KEY },
    body: JSON.stringify({ limit: 1 }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    processed: 1, results: [{ order_id: order.mp_order_id, status: 'not_accredited' }],
  });
  assert.equal(lookups, 1);
  assert.equal(recordedState, 'action_required:waiting_transfer');
  assert.equal(transactionSql.length, 3);
  assert(transactionSql[1].includes('FOR UPDATE'));
  assert.equal(transactionSql[2], 'COMMIT');
});
