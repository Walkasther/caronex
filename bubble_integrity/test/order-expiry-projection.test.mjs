import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import handler from '../src/index.mjs';

const integrationKey = 'local-fixture-integration-key';
function setEnv(t) {
  const env = { BUBBLE_INTEGRATION_KEY: integrationKey, MP_ACCESS_TOKEN: 'local-fixture-MP-key', INTEGRITY_WRITES_ENABLED: 'true' };
  const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}
const post = (path, data = {}) => handler.fetch(new Request('https://fixture.test' + path, {
  method: 'POST', headers: { 'x-integration-key': integrationKey }, body: JSON.stringify(data),
}));

for (const status of ['canceled', 'failed']) {
  test(status + ':expired is persisted exactly once without issuing credits', async (t) => {
    setEnv(t);
    const row = { mp_order_id: 'ORDTSTFIXTURE', external_reference: 'fixture-ref',
      amount_brl: '50.00', state: 'pending' };
    t.mock.method(globalThis, 'fetch', async () => Response.json({
      id: row.mp_order_id, external_reference: row.external_reference, country_code: 'BRA',
      total_amount: '50.00', status, status_detail: 'expired',
    }));
    t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [row] }));
    let writes = 0;
    t.mock.method(pg.Pool.prototype, 'connect', async () => ({ release() {}, async query(sql, params) {
      if (['BEGIN','COMMIT'].includes(sql)) return { rows: [] };
      if (sql.includes('FOR UPDATE')) return { rows: [row] };
      assert.match(sql, /UPDATE bubble_integrity.orders SET state='expired'/);
      assert.deepEqual(params, [row.mp_order_id]); assert.equal(row.state, 'pending');
      row.state = 'expired'; writes++;
      return { rows: [] };
    } }));
    for (let i = 0; i < 2; i++) {
      const reply = await post('/internal/orders/ORDTSTFIXTURE/reconcile');
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), { status: 'not_accredited', order_state: 'expired',
        provider_status: status, provider_detail: 'expired' });
    }
    assert.equal(writes, 1);
  });
}

test('reprojection of a credited order returns historical ledger snapshot without balance writes', async (t) => {
  setEnv(t);
  const row = { mp_order_id:'ORDTSTOLD', external_reference:'fixture-old',
    amount_brl:'50.00', state:'credited', credits:10, bubble_user_id:'fixture-wallet' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: row.mp_order_id, external_reference: row.external_reference, country_code:'BRA',
    total_amount:'50.00', status:'processed', status_detail:'accredited',
  }));
  t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [row] }));
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ release() {}, async query(sql, params) {
    if (['BEGIN','COMMIT'].includes(sql)) return {rows:[]};
    if (sql.includes('FOR UPDATE')) return {rows:[row]};
    assert.match(sql, /^SELECT delta,balance_after FROM bubble_integrity.ledger/);
    assert.deepEqual(params, ['mp:order:ORDTSTOLD','fixture-wallet']);
    return { rows: [{delta:10,balance_after:29}] };
  } }));
  const reply = await post('/internal/orders/ORDTSTOLD/reconcile');
  assert.deepEqual(await reply.json(), { status:'already_credited', balance:29, balance_before:19 });
});

test('acknowledged projection accepts retries only for its same Bubble record', async (t) => {
  setEnv(t);
  const row = { status:'acked', bubble_thing_id:'1796200000000x123456789012345678' };
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({release(){},async query(sql) {
    if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)) return {rows:[]};
    assert.match(sql, /SELECT \* FROM bubble_integrity.projection_outbox/);
    return { rows:[row] };
  }}));
  const path = '/internal/projections/ack';
  const payload = { projection_key:'ledger:fixture', claim_token:'fixture-lease', bubble_thing_id:row.bubble_thing_id };
  const ok = await post(path,payload);
  assert.equal(ok.status,200);
  assert.deepEqual(await ok.json(),{status:'acked',repeated:true});
  const conflict = await post(path,{...payload,bubble_thing_id:'1796200000000x999999999999999999'});
  assert.equal(conflict.status,409);
});
